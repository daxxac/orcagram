import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type {
  AskRequestParsed,
  AskResult,
  FileRef,
  Logger,
  NotifyRequestParsed,
  NotifyResult,
} from '@orcagram/shared'
import { errorMessage, isOrcagramError, newId, OrcagramError, sha256 } from '@orcagram/shared'
import type { ActionRegistry } from './actions.js'
import { Slots } from './coalesce.js'
import type { OrcagramConfig } from './config.js'
import {
  checkOutboundFile,
  type OrcagramFolders,
  type OutboundFileScope,
  readOutboundFile,
} from './files/outbound-policy.js'
import { isSilent, renderCard } from './format/cards.js'
import type { Strings } from './i18n.js'
import type { AgentHost } from './ports/agent-host.js'
import { type ButtonRows, type Messenger, type OutgoingFile, PartialSendError } from './ports/messenger.js'
import type { BindingKind, Store, StoredNotification, StoredProject, StoredSession } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'
import type { QuestionService } from './questions.js'
import type { SessionRegistry } from './sessions.js'
import type { TopicService } from './topics.js'

const PHOTO_LIMIT = 10 * 1024 * 1024
const PHOTO_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm'])

export interface NotifierDeps {
  host: AgentHost
  store: Store
  messenger: Messenger
  config: OrcagramConfig
  logger: Logger
  clock: Clock
  strings: () => Strings
  topics: TopicService
  actions: ActionRegistry
  sessions: SessionRegistry
  questions: QuestionService
  isMuted: (projectId: string | null) => boolean
  /** Folders any agent may send files from (temp, Orcagram's inbox, folders the user allowed). */
  sharedFileRoots: () => string[]
  /** Orcagram's own folder, never sent from (except its inbox). */
  orcagram: OrcagramFolders
}

interface Source {
  project: StoredProject | null
  session: StoredSession | null
  agentType: string | null
  branch: string | null
  worktreeId: string | null
  paneKey: string | null
  terminalHandle: string | null
  incarnationId: string | null
  warnings: string[]
}

interface PostInput {
  type: StoredNotification['type']
  title: string | null
  body: string
  priority: StoredNotification['priority']
  silent: boolean | undefined
  replyMode: 'terminal' | 'return'
  actions: Array<{ label: string; value: string }>
  files: FileRef[]
  dedupeKey: string | undefined
  expiresInSec: number | null
  source: Source
  /** An answer read from the agent's conversation (TurnRelay): no type line; the relay dedupes it. */
  relayed: boolean
  replyTo: number | null
}

/** A file cleared for sending: its resolved path, size and content digest (its content is not kept). */
interface CheckedFile {
  ref: FileRef
  path: string
  size: number
  digest: string
}

/**
 * Uploads running at once, daemon-wide. A file's content is held in memory from its read to the end
 * of its upload, and nowhere else: so however many requests come in, at most this many files (of
 * up to 50 MB each) are in memory. A per-request cap would not bound parallel requests.
 */
const UPLOAD_SLOTS = 2

export interface Posted {
  notification: StoredNotification
  deduplicated: boolean
  threadId: number | null
  /** What of the card did not go out (stored on the notification; see `StoredNotification.warnings`). */
  warnings: string[]
  /**
   * The card's text when only its first parts went out (the notification holds their ids): to be
   * finished with `finishCard`. Null when the whole text was posted.
   */
  unfinished: string | null
}

function digestOf(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export function fileKind(file: FileRef, size: number): OutgoingFile['kind'] {
  if (file.kind !== 'auto') return file.kind
  const ext = path.extname(file.path).toLowerCase()
  if (PHOTO_EXT.has(ext) && size <= PHOTO_LIMIT) return 'photo'
  if (VIDEO_EXT.has(ext)) return 'video'
  return 'document'
}

/** Turns agent notifications and questions into Telegram cards bound to their sessions. */
export class Notifier {
  /** Posts in flight by dedupe hash: an identical request waits for it instead of posting again. */
  private readonly posting = new Map<string, Promise<Posted>>()
  private readonly uploads = new Slots(UPLOAD_SLOTS)

  constructor(private readonly deps: NotifierDeps) {}

  async notify(req: NotifyRequestParsed): Promise<NotifyResult> {
    const source = await this.resolveSource(req.sessionId, req.project, req.caller)
    const { notification, deduplicated, threadId, warnings } = await this.post({
      type: req.type,
      title: req.title ?? null,
      body: req.message,
      priority: req.priority,
      silent: req.silent,
      replyMode: req.replyMode,
      actions: req.actions ?? [],
      files: req.files ?? [],
      dedupeKey: req.dedupeKey,
      expiresInSec: null,
      source,
      relayed: false,
      replyTo: null,
    })
    return {
      notificationId: notification.id,
      deduplicated,
      messageIds: notification.messageIds,
      project: source.project ? { id: source.project.id, name: source.project.name } : null,
      threadId,
      link:
        notification.messageIds[0] !== undefined
          ? this.deps.messenger.messageLink(notification.messageIds[0], threadId)
          : null,
      routable: source.session !== null,
      sessionId: source.session?.sessionId ?? null,
      warnings: [...source.warnings, ...warnings],
    }
  }

  /**
   * Posts an agent's answer read from its own conversation (TurnRelay), bound to its session like
   * any card, so a reply goes back to the agent.
   */
  async relay(input: {
    session: StoredSession
    body: string
    replyTo: number | null
    silent: boolean
  }): Promise<Posted> {
    const s = input.session
    return this.post({
      type: 'info',
      title: null,
      body: input.body,
      priority: 'normal',
      silent: input.silent,
      replyMode: 'terminal',
      actions: [],
      files: [],
      dedupeKey: undefined,
      expiresInSec: null,
      relayed: true,
      replyTo: input.replyTo,
      source: {
        project: s.projectId ? this.deps.store.getProject(s.projectId) : null,
        session: s,
        agentType: s.agentType,
        branch: s.branch,
        worktreeId: s.worktreeId,
        paneKey: s.paneKey,
        terminalHandle: s.terminalHandle,
        incarnationId: s.incarnationId,
        warnings: [],
      },
    })
  }

  /**
   * Posts the rest of a card whose text was cut short (`Posted.unfinished`), after the parts that
   * went out, and binds the new parts like the first. Throws when Telegram fails again; a
   * `PartialSendError` then means some more parts went out, and they are recorded already.
   */
  async finishCard(notificationId: string, markdown: string): Promise<StoredNotification> {
    const n = this.deps.store.getNotification(notificationId)
    if (!n) throw new OrcagramError('not_found', `No notification ${notificationId}`)
    if (n.textParts === undefined)
      throw new OrcagramError(
        'invalid_request',
        `Notification ${notificationId} has no record of its text parts`,
      )
    try {
      // Its files are among its messages too: only the text parts count.
      const ids = await this.deps.messenger.sendText(n.threadId, {
        markdown,
        silent: true,
        resumeAfter: n.textParts,
      })
      return this.addParts(n, ids)
    } catch (err) {
      if (err instanceof PartialSendError) this.addParts(n, err.postedIds)
      throw err
    }
  }

  private addParts(n: StoredNotification, ids: readonly number[]): StoredNotification {
    const { store } = this.deps
    const binding = n.messageIds[0] !== undefined ? store.getBinding(n.messageIds[0]) : null
    return store.transaction(() => {
      const current = store.getNotification(n.id) ?? n
      const next = {
        ...current,
        messageIds: [...current.messageIds, ...ids],
        textParts: (current.textParts ?? 0) + ids.length,
      }
      store.saveNotification(next)
      if (binding) for (const messageId of ids) store.saveBinding({ ...binding, messageId })
      return next
    })
  }

  /** Posts a question; with `waitSec` waits for the answer while `signal` (the caller) is alive. */
  async ask(req: AskRequestParsed, signal?: AbortSignal): Promise<AskResult> {
    const source = await this.resolveSource(req.sessionId, req.project, req.caller)
    const { notification, threadId } = await this.post({
      type: req.type,
      title: req.title ?? null,
      body: req.question,
      priority: req.priority,
      silent: undefined,
      replyMode: 'return',
      actions: req.options ?? [],
      files: [],
      dedupeKey: undefined,
      expiresInSec: req.expiresInSec,
      source,
      relayed: false,
      replyTo: null,
    })
    const settled =
      req.waitSec > 0 ? await this.deps.questions.wait(notification.id, req.waitSec, signal) : notification
    const result = this.deps.questions.result(settled)
    const first = notification.messageIds[0]
    return { ...result, link: first !== undefined ? this.deps.messenger.messageLink(first, threadId) : null }
  }

  /** Works out project, agent and session from the explicit fields or the caller's environment. */
  async resolveSource(
    sessionId: string | undefined,
    projectRef: string | undefined,
    caller: NotifyRequestParsed['caller'],
  ): Promise<Source> {
    const { host, store, sessions, logger } = this.deps
    const source: Source = {
      project: null,
      session: null,
      agentType: null,
      branch: null,
      worktreeId: null,
      paneKey: null,
      terminalHandle: null,
      incarnationId: null,
      warnings: [],
    }
    let projectId: string | null = null

    if (sessionId) {
      let session = store.getSession(sessionId)
      if (!session) {
        await sessions.refresh()
        session = store.getSession(sessionId)
      }
      if (session) this.applySession(source, session)
      else source.warnings.push(`Unknown session ${sessionId}; replies cannot be routed.`)
      projectId = source.session?.projectId ?? null
    } else if (caller) {
      try {
        const identity = await host.resolveCaller(caller)
        if (identity.session) this.applySession(source, sessions.remember(identity.session))
        projectId = identity.projectId ?? source.session?.projectId ?? null
        source.branch = source.branch ?? identity.branch
        source.worktreeId = source.worktreeId ?? identity.worktreeId
        source.agentType = source.agentType ?? identity.agentTypeHint
        if (!identity.session && identity.terminal) {
          // An agent on its first turn: Orca names its session only once it reports in. The card
          // remembers the terminal, so an answer to `ask_user` can still find the agent later.
          source.paneKey = identity.terminal.paneKey
          source.terminalHandle = identity.terminal.handle
          source.incarnationId = identity.terminal.incarnationId
          source.warnings.push(
            'Orca reports no agent session in this terminal yet, so replies to this message cannot be delivered.',
          )
        }
      } catch (err) {
        logger.warn('caller resolution failed', { err })
        source.warnings.push('Could not identify the calling agent (host unavailable).')
      }
    }

    if (projectRef) {
      const byRef = this.findProject(projectRef) ?? (await this.lookupHostProject(projectRef))
      if (byRef) projectId = byRef.id
      else source.warnings.push(`Unknown project "${projectRef}"; posted to General.`)
    }
    if (projectId) source.project = store.getProject(projectId) ?? (await this.lookupHostProject(projectId))
    return source
  }

  private applySession(source: Source, session: StoredSession): void {
    source.session = session
    source.agentType = session.agentType
    source.branch = session.branch
    source.worktreeId = session.worktreeId
    source.paneKey = session.paneKey
    source.terminalHandle = session.terminalHandle
    source.incarnationId = session.incarnationId
  }

  private findProject(ref: string): StoredProject | null {
    const { store } = this.deps
    const direct = store.getProject(ref)
    if (direct) return direct
    const lower = ref.trim().toLowerCase()
    const matches = store.listProjects().filter((p) => !p.removed && p.name.toLowerCase() === lower)
    return matches.length === 1 ? matches[0]! : null
  }

  private async lookupHostProject(ref: string): Promise<StoredProject | null> {
    try {
      const projects = await this.deps.host.listProjects()
      const lower = ref.toLowerCase()
      const hp = projects.find((p) => p.id === ref) ?? projects.find((p) => p.name.toLowerCase() === lower)
      if (!hp) return null
      return await this.deps.topics.upsertFromHost(hp, new Set(projects.map((p) => p.id)))
    } catch (err) {
      this.deps.logger.warn('could not look the project up in the host', { ref, err })
      return null
    }
  }

  private async threadFor(project: StoredProject | null): Promise<number | null> {
    if (!project) return null
    if (project.mode === 'off') {
      throw new OrcagramError(
        'forbidden',
        `Notifications for project "${project.name}" are turned off in Orcagram.`,
      )
    }
    if (project.mode === 'general') return null
    return this.deps.topics.ensureTopic(project.id)
  }

  private dedupeHash(input: PostInput, files: readonly CheckedFile[]): string | null {
    if (input.relayed || this.deps.config.notifications.dedupeWindowSec <= 0) return null
    const scope =
      input.source.session?.sessionId ?? input.source.paneKey ?? input.source.project?.id ?? 'general'
    if (input.dedupeKey) return sha256(`key|${input.dedupeKey}|${input.source.project?.id ?? ''}`)
    if (input.replyMode === 'return') return null
    return sha256(
      [
        'auto',
        input.type,
        input.title ?? '',
        input.body,
        scope,
        // Same path, new content (a fresh screenshot) is a new message.
        files.map((f) => f.digest).join(','),
      ].join('|'),
    )
  }

  /**
   * Posts a card, unless an identical one (same dedupe hash) went out inside the dedupe window or
   * is going out right now: then that one is returned, `deduplicated`.
   *
   * Once the card's text is posted the notification counts as sent, even if some of its files then
   * fail to upload: those are reported in `warnings`, and a retry of the same request inside the
   * window returns the posted card instead of posting a second one. Send failed files again on
   * their own. Only when the card itself cannot be posted does the request fail and a retry post.
   */
  private async post(input: PostInput): Promise<Posted> {
    const { store, clock, config } = this.deps
    const files = this.checkFiles(input)
    const hash = this.dedupeHash(input, files)
    if (!hash) return this.send(input, files, null)
    // Look and reserve without yielding in between, so two identical requests never both post.
    for (;;) {
      // An identical card still going out (files uploading) is waited for: its outcome, files and
      // warnings included, is only known once it is done.
      const inflight = this.posting.get(hash)
      if (inflight) {
        // Its outcome is its caller's; this request only waits to see whether a card went out.
        await Promise.allSettled([inflight])
        continue
      }
      const since = clock.now() - config.notifications.dedupeWindowSec * 1000
      const previous = store.findRecentByDedupe(hash, since)
      if (previous) {
        // What did not go out then did not go out now either: the caller learns it again.
        const warnings = previous.warnings ?? []
        return {
          notification: previous,
          deduplicated: true,
          threadId: previous.threadId,
          warnings,
          unfinished: null,
        }
      }
      break
    }
    const sending = this.send(input, files, hash)
    this.posting.set(hash, sending)
    try {
      return await sending
    } finally {
      this.posting.delete(hash)
    }
  }

  private async send(input: PostInput, files: readonly CheckedFile[], hash: string | null): Promise<Posted> {
    const { store, messenger, clock, config, actions, sessions, topics, logger } = this.deps
    const now = clock.now()
    const { source } = input

    let threadId = await this.threadFor(source.project)
    const asks = input.type === 'question' || input.type === 'approval'
    const notificationId = newId()
    const routable = source.session !== null
    const sameKind = source.session
      ? sessions
          .live(source.session.projectId ?? undefined)
          .filter((x) => x.agentType === source.session!.agentType && x.branch === source.session!.branch)
          .length > 1
      : false

    const group = actions.group()
    const buttons: ButtonRows = []
    const canAnswer = routable || input.replyMode === 'return'
    if (canAnswer && input.actions.length > 0) {
      let row = []
      for (const action of input.actions) {
        row.push(
          group.button('answer', action.label, { notificationId, value: action.value, label: action.label }),
        )
        if (row.length === 2 || action.label.length > 18) {
          buttons.push(row)
          row = []
        }
      }
      if (row.length) buttons.push(row)
    }

    const replyTo = input.replyTo ?? undefined
    const markdown = renderCard(this.deps.strings(), {
      type: input.type,
      title: input.title,
      body: input.body,
      agentType: source.agentType,
      branch: source.branch,
      sessionTitle: source.session?.title ?? null,
      projectName: threadId === null ? (source.project?.name ?? null) : null,
      showSessionTitle: sameKind,
      routable: canAnswer,
      hasButtons: buttons.length > 0,
      replyMode: input.replyMode,
      relayed: input.relayed,
    })
    const silent = isSilent({
      type: input.type,
      priority: input.priority,
      explicit: input.silent,
      silentTypes: config.notifications.silentTypes,
      muted: this.deps.isMuted(source.project?.id ?? null),
    })

    const text = { markdown, buttons, silent, replyTo }
    let messageIds: number[]
    let cutShort: PartialSendError | null = null
    try {
      try {
        messageIds = await messenger.sendText(threadId, text)
      } catch (err) {
        if (
          err instanceof PartialSendError ||
          !isOrcagramError(err, 'not_found') ||
          !source.project ||
          threadId === null
        )
          throw err
        // The topic was deleted in Telegram: recreate it once and retry.
        topics.forgetTopic(source.project.id)
        threadId = await topics.ensureTopic(source.project.id)
        messageIds = await messenger.sendText(threadId, text)
      }
    } catch (err) {
      if (!(err instanceof PartialSendError)) throw err
      // The first parts are out: they stand as the card, bound like one; the rest is reported.
      logger.warn('card text cut short', { notificationId, posted: err.postedIds.length, err })
      messageIds = err.postedIds
      cutShort = err
    }
    const warnings = cutShort
      ? [`Only the first ${messageIds.length} part(s) of the message were posted: ${cutShort.message}`]
      : []

    const kind: BindingKind = asks ? 'question' : 'notification'
    const notification: StoredNotification = {
      id: notificationId,
      type: input.type,
      title: input.title,
      body: input.body,
      priority: input.priority,
      projectId: source.project?.id ?? null,
      sessionId: source.session?.sessionId ?? null,
      agentType: source.agentType,
      branch: source.branch,
      threadId,
      messageIds,
      // Long text is split in parts; the buttons go with the last one (not posted when cut short).
      buttonMessageId: buttons.length > 0 && !cutShort ? (messageIds.at(-1) ?? null) : null,
      replyMode: input.replyMode,
      dedupeHash: hash,
      warnings: [...warnings],
      textParts: messageIds.length,
      status: asks && canAnswer ? 'open' : 'sent',
      createdAt: now,
      expiresAt: input.expiresInSec ? now + input.expiresInSec * 1000 : null,
      answer: null,
      answeredAt: null,
      answerConsumedAt: null,
      answerConsumedVia: null,
    }
    const bind = (messageId: number) =>
      store.saveBinding({
        messageId,
        threadId,
        kind,
        projectId: notification.projectId,
        sessionId: notification.sessionId,
        agentType: source.agentType,
        paneKey: source.paneKey,
        terminalHandle: source.terminalHandle,
        incarnationId: source.incarnationId,
        worktreeId: source.worktreeId,
        branch: source.branch,
        notificationId,
        replyMode: canAnswer ? input.replyMode : 'none',
        createdAt: now,
      })
    // Saved before any upload: a button pressed while files go out already finds its question.
    store.transaction(() => {
      store.saveNotification(notification)
      for (const messageId of messageIds) bind(messageId)
    })

    // One file at a time, read just before its upload (see `UPLOAD_SLOTS`).
    const scope = files.length > 0 ? this.fileScope(source) : null
    for (const file of files) {
      let id: number
      try {
        id = await this.uploads.run(() => this.upload(threadId, file, scope!, messageIds[0]))
      } catch (err) {
        logger.warn('file upload failed; the card stands without it', {
          notificationId,
          file: file.path,
          err,
        })
        warnings.push(
          `Could not upload ${file.ref.path}: ${errorMessage(err)}. The message was posted without it.`,
        )
        continue
      }
      store.transaction(() => {
        const current = store.getNotification(notificationId) ?? notification
        store.saveNotification({ ...current, messageIds: [...current.messageIds, id] })
        bind(id)
      })
    }
    if (warnings.length > 0) {
      const current = store.getNotification(notificationId) ?? notification
      store.saveNotification({ ...current, warnings })
    }
    return {
      notification: store.getNotification(notificationId) ?? notification,
      deduplicated: false,
      threadId,
      warnings,
      unfinished: cutShort ? markdown : null,
    }
  }

  /**
   * Reads a cleared file again, checked as before, and uploads that content — only if it is still
   * the content that was cleared (and deduplicated on).
   */
  private async upload(
    threadId: number | null,
    file: CheckedFile,
    scope: OutboundFileScope,
    replyTo: number | undefined,
  ): Promise<number> {
    const read = readOutboundFile(file.ref.path, scope)
    if (digestOf(read.data) !== file.digest)
      throw new OrcagramError('conflict', 'it changed after it was checked')
    return this.deps.messenger.sendFile(threadId, {
      data: read.data,
      name: file.ref.name ?? path.basename(file.ref.path),
      kind: fileKind(file.ref, read.size),
      replyTo,
      silent: true,
    })
  }

  /** Where the source's files may come from; see `checkOutboundFile`. */
  private fileScope(source: Source): OutboundFileScope {
    const projectPaths = [...(source.project?.paths ?? [])]
    if (source.session?.worktreePath) projectPaths.push(source.session.worktreePath)
    return {
      projectPaths,
      sharedRoots: this.deps.sharedFileRoots(),
      homeDir: os.homedir(),
      orcagram: this.deps.orcagram,
    }
  }

  /**
   * Clears every file for sending before anything is posted, keeping only its digest; see
   * `checkOutboundFile`.
   */
  private checkFiles(input: PostInput): CheckedFile[] {
    if (!input.files.length) return []
    const scope = this.fileScope(input.source)
    return input.files.map((ref) => {
      const { path: real, size, digest } = checkOutboundFile(ref.path, scope)
      return { ref, path: real, size, digest }
    })
  }
}
