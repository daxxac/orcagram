import fs from 'node:fs'
import path from 'node:path'
import type { Logger } from '@orcagram/shared'
import { errorMessage, sleep } from '@orcagram/shared'
import type { ActionRegistry } from './actions.js'
import { OrderedLanes } from './coalesce.js'
import type { CommandHandler } from './commands.js'
import type { OrcagramConfig } from './config.js'
import { STATIC_ACTIONS } from './dashboard.js'
import type { DeliveryService } from './delivery.js'
import { REACTION } from './delivery.js'
import { agentLabel } from './format/agents.js'
import { mdEscape, plainSnippet } from './format/markdown.js'
import type { Strings } from './i18n.js'
import type { AgentHost } from './ports/agent-host.js'
import type {
  ButtonRows,
  DownloadedFile,
  InboundAction,
  InboundAttachment,
  InboundEvent,
  InboundMessage,
  Messenger,
} from './ports/messenger.js'
import type {
  MessageBinding,
  Store,
  StoredDelivery,
  StoredNotification,
  StoredSession,
} from './ports/store.js'
import type { Clock, Transcriber } from './ports/transcriber.js'
import { closePrompt } from './prompts.js'
import type { QuestionService } from './questions.js'
import type { SessionRegistry } from './sessions.js'
import type { TopicService } from './topics.js'

export interface InboundDeps {
  host: AgentHost
  store: Store
  messenger: Messenger
  config: OrcagramConfig
  logger: Logger
  clock: Clock
  strings: () => Strings
  topics: TopicService
  sessions: SessionRegistry
  delivery: DeliveryService
  questions: QuestionService
  actions: ActionRegistry
  commands: CommandHandler
  transcriber: Transcriber | null
  inboxDir: string
  /** Aborts on shutdown: downloads, transcriptions and waits in the background stop. */
  signal: AbortSignal
  onChange: () => void
}

/** How often, and how many times, a resumed agent is looked for before its message is given up. */
const RESUME_POLL_MS = 3000
const RESUME_POLLS = 20

/** What became of a message's attachments. */
interface SavedAttachments {
  files: string[]
  /** Lines for the agent naming attachments that did not arrive, and why. */
  missing: string[]
}

type Transcribed = { ok: true; text: string } | { ok: false; reason: string }

/** Messages of one topic reach the agents in the order they were sent. */
function laneOf(event: InboundMessage): string {
  return `thread:${event.threadId ?? 0}`
}

/** Parses `/cmd@bot args`; returns null for text that is not a command. */
export function parseCommand(text: string): { name: string; bot: string | null; args: string } | null {
  const m = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return null
  return { name: m[1]!.toLowerCase(), bot: m[2] ?? null, args: (m[3] ?? '').trim() }
}

/** How the user answered: by voice, by a button, or by writing a reply. */
function answerSource(draft: StoredDelivery): 'voice' | 'button' | 'reply' {
  return draft.origin === 'voice' ? 'voice' : draft.origin === 'button' ? 'button' : 'reply'
}

/** Routes everything the user does in Telegram: messages, voice, files, buttons, topic renames. */
export class InboundHandler {
  private readonly tasks = new Set<Promise<unknown>>()
  /** Places of messages on their way to agents, per topic (see `laneOf`). */
  private readonly lanes = new OrderedLanes()
  private agentTypesCache: { at: number; types: Awaited<ReturnType<AgentHost['listAgentTypes']>> } | null =
    null

  constructor(private readonly deps: InboundDeps) {}

  /** For best-effort UI touches (reactions, spinner answers, edits): failures are logged, not fatal. */
  private readonly soft = (err: unknown): void => {
    this.deps.logger.debug('best-effort Telegram call failed', { err })
  }

  get s(): Strings {
    return this.deps.strings()
  }

  /** Waits for background work (transcriptions, launches) — used on shutdown and in tests. */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.allSettled([...this.tasks])
  }

  private background(task: () => Promise<unknown>): void {
    const p = task()
      .catch((err) => this.deps.logger.error('background task failed', { err }))
      .finally(() => this.tasks.delete(p))
    this.tasks.add(p)
  }

  authorized(event: InboundEvent): boolean {
    const { config } = this.deps
    if (event.from.isBot) return false
    return event.chatId === config.telegram.chatId && config.telegram.ownerIds.includes(event.from.id)
  }

  async handle(event: InboundEvent): Promise<void> {
    const { store, clock, logger } = this.deps
    if (!this.authorized(event)) {
      if (event.kind === 'message' || event.kind === 'action') {
        store.audit({
          at: clock.now(),
          event: 'inbound.rejected',
          details: { kind: event.kind, chatId: event.chatId, from: event.from.id },
        })
        logger.info('ignored update from a non-allowlisted sender', {
          chatId: event.chatId,
          from: event.from.id,
        })
        if (event.kind === 'action') await this.deps.messenger.answerAction(event.actionId).catch(this.soft)
      }
      return
    }
    switch (event.kind) {
      case 'message':
        return this.onMessage(event)
      case 'action':
        return this.onAction(event)
      case 'thread_renamed':
        if (this.deps.topics.onThreadRenamed(event.threadId ?? -1, event.title)) {
          logger.info('topic renamed by the user; automatic renames stop', { threadId: event.threadId })
          this.deps.onChange()
        }
        return
      case 'membership':
        store.audit({
          at: clock.now(),
          event: 'bot.membership',
          details: { chatId: event.chatId, status: event.status },
        })
        return
    }
  }

  // ── messages ─────────────────────────────────────────────────────────────────────────────

  private async onMessage(event: InboundMessage): Promise<void> {
    const { store, commands } = this.deps
    const text = event.text.trim()

    // A reply to "send the corrected text" prompt edits a pending voice draft.
    if (event.replyToMessageId !== null) {
      const draftId = store.getState<string>(`voiceEdit:${event.replyToMessageId}`)
      if (draftId && text) {
        store.setState(`voiceEdit:${event.replyToMessageId}`, null)
        const draft = store.getDelivery(draftId)
        if (draft && draft.status === 'draft') {
          await this.deps.messenger.deleteMessage(event.replyToMessageId).catch(this.soft)
          // The corrected transcript stays in the chat as what was sent (see voice_send).
          const edited = { ...draft, text, statusMessageId: null, updatedAt: this.deps.clock.now() }
          store.saveDelivery(edited)
          if (draft.statusMessageId !== null) {
            await this.deps.messenger
              .editText(draft.statusMessageId, {
                markdown: `${this.s.voiceRecognized}\n\n${mdEscape(text)}`,
                buttons: [],
              })
              .catch(this.soft)
          }
          await this.routeDraft(edited)
          return
        }
      }
    }

    // `//compact` sends the agent its own slash command `/compact`.
    const passthrough = text.startsWith('//')
    const cmd = passthrough ? null : parseCommand(text)
    const addressee = cmd ? commands.addressee(cmd.name, cmd.bot) : 'agent'
    // Another bot's command is neither ours nor the agent's.
    if (addressee === 'other') return
    if (cmd && addressee === 'us') {
      await commands.run(cmd.name, cmd.args, event)
      return
    }
    const body = passthrough ? text.slice(1) : text

    const project = event.threadId !== null ? store.getProjectByThread(event.threadId) : null
    const binding = event.replyToMessageId !== null ? store.getBinding(event.replyToMessageId) : null
    // Topics that Orcagram does not own (e.g. product alerts) are left alone.
    if (event.threadId !== null && !project && !binding) return

    const projectId = project?.id ?? binding?.projectId ?? null
    const voice = event.attachments.find((a) => a.kind === 'voice' || a.kind === 'audio')
    if (voice) {
      await this.onVoice(event, voice, projectId)
      return
    }

    await this.react(event.messageId, REACTION.received)
    // Behind a voice message still being transcribed, the message waits for it in the background,
    // so the topic's other updates (commands, buttons) are not held up meanwhile.
    const place = this.lanes.reserve(laneOf(event))
    const send = () => this.sendMessage(event, body, projectId, binding !== null)
    if (place.ahead) this.background(() => place.run(send))
    else await place.run(send)
  }

  private async sendMessage(
    event: InboundMessage,
    body: string,
    projectId: string | null,
    isReply: boolean,
  ): Promise<void> {
    const { files, missing } = await this.saveAttachments(event)
    // A note on what did not arrive goes along, but alone it is nothing for the agent to act on.
    if (!body && files.length === 0) return
    const draft = this.deps.delivery.createDraft({
      origin: isReply ? 'reply' : 'message',
      text: [body, ...missing].filter(Boolean).join('\n\n'),
      files,
      threadId: event.threadId,
      sourceMessageId: event.messageId,
      replyToMessageId: event.replyToMessageId,
      projectId,
    })
    await this.routeDraft(draft)
  }

  /**
   * Downloads a message's files (not its voice note) into the inbox. An attachment that is too
   * large — judged from the size Telegram reports, before downloading — or fails to download is
   * left out: the user is told which and why, and the agent gets a line saying so.
   */
  private async saveAttachments(event: InboundMessage): Promise<SavedAttachments> {
    const { messenger, config, inboxDir, clock, logger, signal } = this.deps
    const s = this.s
    const files: string[] = []
    const missing: string[] = []
    const dir = path.join(inboxDir, new Date(clock.now()).toISOString().slice(0, 10))
    const limitMb = Math.round(config.attachments.maxBytes / 1048576)
    for (const att of event.attachments) {
      if (att.kind === 'voice' || att.kind === 'audio') continue
      const name = att.name ?? att.kind
      if (att.size !== null && att.size > config.attachments.maxBytes) {
        await this.reply(event, s.fileTooLarge(mdEscape(name), limitMb))
        missing.push(s.attachmentMissing(name, s.attachmentTooLarge(limitMb)))
        continue
      }
      let saved: DownloadedFile
      try {
        saved = await messenger.download(att, dir, signal)
      } catch (err) {
        logger.warn('attachment download failed', { fileId: att.fileId, name, err })
        await this.reply(event, s.attachmentFailed(mdEscape(name), mdEscape(errorMessage(err))))
        missing.push(s.attachmentMissing(name, errorMessage(err)))
        continue
      }
      if (saved.size > config.attachments.maxBytes) {
        fs.rmSync(saved.path, { force: true })
        await this.reply(event, s.fileTooLarge(mdEscape(saved.name), limitMb))
        missing.push(s.attachmentMissing(saved.name, s.attachmentTooLarge(limitMb)))
        continue
      }
      files.push(saved.path)
    }
    return { files, missing }
  }

  private async onVoice(
    event: InboundMessage,
    voice: InboundAttachment,
    projectId: string | null,
  ): Promise<void> {
    const { transcriber, messenger, config } = this.deps
    if (!transcriber) {
      await this.reply(event, this.s.voiceUnavailable)
      return
    }
    if (voice.size !== null && voice.size > config.attachments.maxBytes) {
      const limitMb = Math.round(config.attachments.maxBytes / 1048576)
      await this.reply(event, this.s.fileTooLarge(mdEscape(voice.name ?? voice.kind), limitMb))
      return
    }
    await this.react(event.messageId, REACTION.received)
    const [statusId] = await messenger.sendText(event.threadId, {
      markdown: this.s.voiceTranscribing,
      replyTo: event.messageId,
      silent: true,
    })
    // Sent without confirmation, the transcript keeps the voice message's place among the topic's
    // messages; the transcription itself starts right away, whatever is ahead of it.
    const place = config.voice.autoSend ? this.lanes.reserve(laneOf(event)) : null
    const transcribed = this.transcribe(transcriber, voice)
    this.background(async () => {
      const present = () => this.presentTranscript(event, statusId ?? null, transcribed, projectId)
      await (place ? place.run(present) : present())
    })
  }

  /** Downloads and transcribes a voice note; a failure is the reason, for the user. */
  private async transcribe(transcriber: Transcriber, voice: InboundAttachment): Promise<Transcribed> {
    const { messenger, config, inboxDir, logger, signal } = this.deps
    let audioPath: string | null = null
    try {
      const audio = await messenger.download(voice, path.join(inboxDir, 'voice'), signal)
      audioPath = audio.path
      const result = await transcriber.transcribe(audio.path, {
        languageHint: config.voice.language ?? null,
        signal,
      })
      return { ok: true, text: result.text.trim() }
    } catch (err) {
      logger.warn('voice transcription failed', { fileId: voice.fileId, err })
      return { ok: false, reason: errorMessage(err) }
    } finally {
      if (audioPath) fs.rmSync(audioPath, { force: true })
    }
  }

  /** Shows the transcript: sent right away (`voice.autoSend`) or with send / edit / cancel buttons. */
  private async presentTranscript(
    event: InboundMessage,
    statusId: number | null,
    transcribed: Promise<Transcribed>,
    projectId: string | null,
  ): Promise<void> {
    const { messenger, config, delivery, store } = this.deps
    const result = await transcribed
    if (!result.ok || !result.text) {
      const reason = result.ok ? 'empty transcript' : mdEscape(result.reason)
      if (statusId !== null)
        await messenger.editText(statusId, { markdown: this.s.voiceFailed(reason) }).catch(this.soft)
      return
    }
    const transcript = result.text
    const extra = await this.saveAttachments(event)
    const draft = delivery.createDraft({
      origin: 'voice',
      text: [transcript, ...extra.missing].join('\n\n'),
      files: extra.files,
      threadId: event.threadId,
      sourceMessageId: event.messageId,
      replyToMessageId: event.replyToMessageId,
      projectId,
    })
    const quoted = `${this.s.voiceRecognized}\n\n${mdEscape(transcript)}`
    if (config.voice.autoSend) {
      // The transcript stays in the chat as what was sent; it is not a status message.
      if (statusId !== null)
        await messenger.editText(statusId, { markdown: quoted, buttons: [] }).catch(this.soft)
      await this.routeDraft(draft)
      return
    }
    // Until it is sent, the transcript with its buttons is the draft's status message.
    store.saveDelivery({ ...draft, statusMessageId: statusId })
    const group = this.deps.actions.group()
    const last = [group.button('voice_cancel', this.s.cancel, { deliveryId: draft.id })]
    if (this.canStartSession(draft))
      last.unshift(group.button('voice_send', this.s.newSession, { deliveryId: draft.id, newSession: true }))
    const buttons: ButtonRows = [
      [
        group.button('voice_send', this.s.voiceSend, { deliveryId: draft.id }),
        group.button('voice_edit', this.s.voiceEdit, { deliveryId: draft.id }),
      ],
      last,
    ]
    if (statusId !== null) await messenger.editText(statusId, { markdown: quoted, buttons })
  }

  // ── routing ──────────────────────────────────────────────────────────────────────────────

  /** Final text typed into the agent: optional context line, the message, attached file paths. */
  compose(draft: StoredDelivery, context: StoredNotification | null): string {
    const s = this.s
    const raw = draft.text.trim()
    const lines: string[] = []
    const passthrough = raw.startsWith('/') && draft.files.length === 0
    if (!passthrough) {
      if (draft.origin === 'voice') lines.push(s.voicePrefix)
      const answers = draft.origin === 'reply' || draft.origin === 'voice' || draft.origin === 'button'
      if (context && this.deps.config.routing.replyContext && answers) {
        lines.push(s.replyPrefix(plainSnippet(context.title ?? context.body, 70)))
      }
    }
    if (raw) lines.push(raw)
    if (draft.files.length) lines.push('', s.attachedFiles, ...draft.files.map((f) => `- ${f}`))
    return lines.join('\n')
  }

  async routeDraft(draft: StoredDelivery): Promise<void> {
    const { store, delivery, sessions, config } = this.deps
    const binding = draft.replyToMessageId !== null ? store.getBinding(draft.replyToMessageId) : null
    const notification = binding?.notificationId ? store.getNotification(binding.notificationId) : null

    if (notification && notification.status === 'open' && notification.replyMode === 'return') {
      await this.answerQuestion(draft, notification)
      return
    }

    if (binding && binding.kind !== 'system') {
      if (!binding.sessionId || binding.replyMode === 'none') {
        delivery.cancel(draft.id)
        await this.statusReply(draft, this.s.notFromAgent)
        return
      }
      const session = store.getSession(binding.sessionId) ?? this.sessionFromBinding(binding)
      if (notification && notification.status === 'open') this.markAnswered(notification, draft)
      store.saveDelivery({ ...draft, text: this.compose(draft, notification) })
      delivery.target(draft.id, session)
      await delivery.submit(draft.id)
      this.deps.onChange()
      return
    }

    const project = draft.projectId ? store.getProject(draft.projectId) : null
    if (!project) {
      delivery.cancel(draft.id)
      await this.statusReply(draft, this.s.generalHint)
      return
    }
    const live = sessions.live(project.id)
    const terminals = live.filter((x) => x.kind === 'terminal')
    store.saveDelivery({ ...draft, text: this.compose(draft, null) })
    if (terminals.length === 1 && config.routing.autoDeliverSingleAgent) {
      delivery.target(draft.id, terminals[0]!)
      await delivery.submit(draft.id)
      this.deps.onChange()
      return
    }
    if (terminals.length === 0) {
      await this.offerLaunch(
        draft,
        live.length > 0 ? this.s.chatAgentUnsupported : this.s.noLiveAgents(mdEscape(project.name)),
      )
      return
    }
    await this.offerPick(draft, terminals, this.s.pickAgent)
  }

  private sessionFromBinding(binding: MessageBinding): StoredSession {
    const now = this.deps.clock.now()
    return {
      sessionId: binding.sessionId!,
      agentType: binding.agentType ?? 'unknown',
      kind: 'terminal',
      state: 'done',
      stateChangedAt: now,
      projectId: binding.projectId,
      worktreeId: binding.worktreeId,
      worktreePath: null,
      workspaceName: null,
      branch: binding.branch,
      title: null,
      lastAssistantMessage: null,
      paneKey: binding.paneKey,
      terminalHandle: binding.terminalHandle,
      incarnationId: binding.incarnationId,
      live: false,
      firstSeenAt: binding.createdAt,
      lastSeenAt: binding.createdAt,
      endedAt: null,
      activityAt: null,
      resumeRef: null,
    }
  }

  private markAnswered(n: StoredNotification, draft: StoredDelivery): void {
    this.deps.store.saveNotification({
      ...n,
      status: 'answered',
      answeredAt: this.deps.clock.now(),
      answer: {
        text: draft.text,
        source: answerSource(draft),
        at: new Date(this.deps.clock.now()).toISOString(),
        files: draft.files,
      },
      answerConsumedAt: this.deps.clock.now(),
      answerConsumedVia: 'terminal',
    })
  }

  private async answerQuestion(draft: StoredDelivery, n: StoredNotification): Promise<void> {
    const { questions, store, clock, messenger } = this.deps
    const answered = questions.answer(n.id, {
      text: draft.text,
      source: answerSource(draft),
      at: new Date(clock.now()).toISOString(),
      files: draft.files,
    })
    store.saveDelivery({ ...draft, status: 'delivered', reason: 'answer', updatedAt: clock.now() })
    if (draft.sourceMessageId !== null)
      await messenger.react(draft.sourceMessageId, REACTION.delivered).catch(this.soft)
    const carrier = questions.buttonMessage(n)
    if (answered && carrier !== null) await messenger.setButtons(carrier, null).catch(this.soft)
    this.deps.onChange()
  }

  private canStartSession(draft: StoredDelivery): boolean {
    return this.deps.host.capabilities().launch && draft.projectId !== null
  }

  /** `/new`: a message, with its files, for a new session, whoever is live in the project. */
  async startSession(event: InboundMessage, text: string, projectId: string): Promise<void> {
    const { files, missing } = await this.saveAttachments(event)
    const draft = this.deps.delivery.createDraft({
      origin: 'message',
      text: [text, ...missing].filter(Boolean).join('\n\n'),
      files,
      threadId: event.threadId,
      sourceMessageId: event.messageId,
      projectId,
    })
    await this.offerNewSession(draft)
  }

  /** Asks which agent to start with a message that has not been composed yet. */
  private async offerNewSession(draft: StoredDelivery): Promise<void> {
    const composed = { ...draft, text: this.compose(draft, null) }
    this.deps.store.saveDelivery(composed)
    await this.offerLaunch(composed, this.s.newPrompt)
  }

  /** Asks which of `sessions` gets the message; a new session can always take it instead. */
  async offerPick(draft: StoredDelivery, sessions: StoredSession[], prompt: string): Promise<void> {
    const group = this.deps.actions.group()
    const rows: ButtonRows = sessions.slice(0, 12).map((x) => {
      const dup = sessions.filter((y) => y.agentType === x.agentType && y.branch === x.branch).length > 1
      return [
        group.button(
          'route',
          agentLabel({ agentType: x.agentType, branch: x.branch, title: x.title, withTitle: dup }, 48) +
            (x.state === 'done' ? '' : ` · ${this.s.state[x.state]}`),
          { deliveryId: draft.id, sessionId: x.sessionId },
        ),
      ]
    })
    const last = [group.button('cancel_draft', this.s.cancel, { deliveryId: draft.id })]
    if (this.canStartSession(draft))
      last.unshift(group.button('launch', this.s.newSession, { deliveryId: draft.id }))
    rows.push(last)
    await this.statusReply(draft, prompt, rows)
  }

  async agentTypes(projectId: string): Promise<Awaited<ReturnType<AgentHost['listAgentTypes']>>> {
    const now = this.deps.clock.now()
    if (this.agentTypesCache && now - this.agentTypesCache.at < 300_000) return this.agentTypesCache.types
    const types = await this.deps.host.listAgentTypes(projectId)
    this.agentTypesCache = { at: now, types }
    return types
  }

  async offerLaunch(draft: StoredDelivery, headline: string): Promise<void> {
    const group = this.deps.actions.group()
    const rows: ButtonRows = []
    if (this.deps.host.capabilities().launch && draft.projectId) {
      let types: Awaited<ReturnType<AgentHost['listAgentTypes']>> = []
      try {
        types = await this.agentTypes(draft.projectId)
      } catch (err) {
        this.deps.logger.warn('could not list agent types', { err })
      }
      const ordered = [...types].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
      for (let i = 0; i < Math.min(ordered.length, 8); i += 2) {
        rows.push(
          ordered.slice(i, i + 2).map((t) =>
            group.button('launch', `🚀 ${t.name}`, {
              deliveryId: draft.id,
              projectId: draft.projectId,
              agentType: t.id,
            }),
          ),
        )
      }
    }
    rows.push([group.button('cancel_draft', this.s.cancel, { deliveryId: draft.id })])
    const text = rows.length > 1 ? `${headline}\n${this.s.launchOffer}` : headline
    await this.statusReply(draft, text, rows)
  }

  /** Bot reply tied to a draft (choice prompt, hint); remembered as the draft's status message. */
  private async statusReply(draft: StoredDelivery, markdown: string, buttons?: ButtonRows): Promise<void> {
    const { messenger, store } = this.deps
    if (draft.statusMessageId !== null) {
      await messenger.editText(draft.statusMessageId, { markdown, buttons: buttons ?? [] }).catch(this.soft)
      return
    }
    const [id] = await messenger.sendText(draft.threadId, {
      markdown,
      buttons,
      replyTo: draft.sourceMessageId ?? undefined,
      silent: true,
    })
    if (id !== undefined) {
      const latest = store.getDelivery(draft.id) ?? draft
      store.saveDelivery({ ...latest, statusMessageId: id })
    }
  }

  private async react(messageId: number, emoji: string): Promise<void> {
    await this.deps.messenger.react(messageId, emoji).catch(this.soft)
  }

  private async reply(
    event: { threadId: number | null; messageId: number },
    markdown: string,
  ): Promise<void> {
    await this.deps.messenger.sendText(event.threadId, { markdown, replyTo: event.messageId, silent: true })
  }

  // ── buttons ──────────────────────────────────────────────────────────────────────────────

  private async onAction(event: InboundAction): Promise<void> {
    const { actions, messenger, store, delivery, logger } = this.deps
    if (event.data.startsWith('cmd:')) {
      await messenger.answerAction(event.actionId).catch(this.soft)
      await this.deps.commands.staticButton(event)
      return
    }
    const found = actions.lookup(event.data)
    if (found.status === 'unknown') {
      await messenger.answerAction(event.actionId, this.s.actionExpired).catch(this.soft)
      return
    }
    if (found.status === 'used') {
      await messenger.answerAction(event.actionId, this.s.actionUsed).catch(this.soft)
      return
    }
    if (found.status === 'expired') {
      await messenger.answerAction(event.actionId, this.s.actionExpired, true).catch(this.soft)
      if (event.messageId !== null) await messenger.setButtons(event.messageId, null).catch(this.soft)
      return
    }
    const action = found.action
    // Informational buttons (screen, refresh, …) stay usable; everything else is one-time.
    if (action.kind !== 'command' && !actions.consume(action)) {
      await messenger.answerAction(event.actionId, this.s.actionUsed).catch(this.soft)
      return
    }
    await messenger.answerAction(event.actionId).catch(this.soft)
    const p = action.payload
    const deliveryId = typeof p.deliveryId === 'string' ? p.deliveryId : null
    const draft = deliveryId ? store.getDelivery(deliveryId) : null
    try {
      switch (action.kind) {
        case 'answer':
          await this.onAnswerButton(event, p)
          break
        case 'route': {
          const session = typeof p.sessionId === 'string' ? store.getSession(p.sessionId) : null
          if (!draft || !session) break
          delivery.target(draft.id, session)
          await delivery.submit(draft.id)
          this.deps.onChange()
          break
        }
        case 'cancel_draft':
        case 'cancel_delivery':
        case 'voice_cancel': {
          if (draft && !delivery.cancel(draft.id)) {
            // Already being typed or delivered: say so rather than pretend it was stopped.
            if (event.messageId !== null)
              await messenger
                .editText(event.messageId, { markdown: this.s.tooLateToCancel, buttons: [] })
                .catch(this.soft)
            break
          }
          const origin = draft?.sourceMessageId ?? event.replyToMessageId
          await closePrompt(this.deps, event.messageId, origin, REACTION.cancelled, this.s.cancelled)
          this.deps.onChange()
          break
        }
        case 'send_now':
          if (draft) await delivery.submit(draft.id, { interrupt: true })
          break
        case 'retarget': {
          if (!draft) break
          const reopened = delivery.reopen(draft.id, event.messageId)
          if (!reopened) {
            await this.notWaiting(event)
            break
          }
          const others = this.deps.sessions
            .live(reopened.projectId ?? undefined)
            .filter((x) => x.kind === 'terminal' && x.sessionId !== reopened.sessionId)
          await this.offerPick(reopened, others, this.s.pickAgent)
          break
        }
        case 'launch':
          await this.onLaunch(event, p, draft)
          break
        case 'resume':
          await this.onResume(event, p, draft)
          break
        case 'voice_send':
          if (draft && draft.status === 'draft') {
            if (event.messageId !== null) {
              await messenger
                .editText(event.messageId, {
                  markdown: `${this.s.voiceRecognized}\n\n${mdEscape(draft.text)}`,
                  buttons: [],
                })
                .catch(this.soft)
            }
            // The transcript stays in the chat as what was sent, so it is no longer the draft's
            // status message (status messages go away once delivered).
            const sent: StoredDelivery = { ...draft, statusMessageId: null }
            store.saveDelivery(sent)
            await (p.newSession === true ? this.offerNewSession(sent) : this.routeDraft(sent))
          }
          break
        case 'voice_edit':
          if (draft && draft.status === 'draft' && event.messageId !== null) {
            // The button was consumed; offer a fresh "send / cancel" pair after the edit arrives.
            const [promptId] = await messenger.sendText(draft.threadId, {
              markdown: this.s.voiceEditPrompt,
              replyTo: event.messageId,
              forceReply: true,
              silent: true,
            })
            if (promptId !== undefined) store.setState(`voiceEdit:${promptId}`, draft.id)
          }
          break
        case 'confirm':
          await this.deps.commands.confirmed(event, p)
          break
        case 'command':
          await this.deps.commands.button(event, p)
          break
      }
    } catch (err) {
      logger.error('button handling failed', { kind: action.kind, err })
      if (event.messageId !== null)
        await messenger
          .sendText(event.threadId, {
            markdown: this.s.deliveryFailed(mdEscape(errorMessage(err))),
            replyTo: event.messageId,
          })
          .catch(this.soft)
    }
  }

  private async onAnswerButton(event: InboundAction, p: Record<string, unknown>): Promise<void> {
    const { store, questions, delivery, messenger, clock } = this.deps
    const n = typeof p.notificationId === 'string' ? store.getNotification(p.notificationId) : null
    const value = typeof p.value === 'string' ? p.value : ''
    const label = typeof p.label === 'string' ? p.label : value
    if (!n || !value) return
    // The card keeps the chosen option as its only button, instead of a confirmation message.
    const stamp = async () => {
      if (event.messageId === null) return
      await messenger
        .setButtons(event.messageId, [[{ text: `✅ ${label}`, data: STATIC_ACTIONS.chosen }]])
        .catch(this.soft)
    }
    if (n.replyMode === 'return') {
      if (n.status === 'open') {
        questions.answer(n.id, {
          text: value,
          source: 'button',
          at: new Date(clock.now()).toISOString(),
          files: [],
        })
        await stamp()
      }
      this.deps.onChange()
      return
    }
    // A button on a terminal-mode card answers like a reply to that card: the same session checks,
    // the same "session ended" choices, never a silent drop. The card stands in for the user's
    // message, so it gets the 👍 once the answer is typed.
    const draft = delivery.createDraft({
      origin: 'button',
      text: value,
      threadId: event.threadId,
      sourceMessageId: event.messageId,
      replyToMessageId: event.messageId,
      projectId: n.projectId,
    })
    await stamp()
    await this.routeDraft(draft)
    this.deps.onChange()
  }

  private async onLaunch(
    event: InboundAction,
    p: Record<string, unknown>,
    draft: StoredDelivery | null,
  ): Promise<void> {
    const { host, messenger, store, delivery, clock } = this.deps
    const projectId = typeof p.projectId === 'string' ? p.projectId : (draft?.projectId ?? null)
    const agentType = typeof p.agentType === 'string' ? p.agentType : null
    if (!projectId) return
    if (!agentType) {
      // First step of "new session", from the agent picker (the message is still a draft) or from
      // a failed delivery: choose the agent.
      if (!draft) return
      const open = draft.status === 'draft' ? draft : delivery.reopen(draft.id, event.messageId)
      if (!open) await this.notWaiting(event)
      else await this.offerLaunch(open, this.s.newPrompt)
      return
    }
    const name = agentLabel({ agentType, branch: null })
    try {
      // Drafts reach this point already composed (context line, file list) by routeDraft or /new.
      const prompt = draft?.text.trim() ? draft.text : undefined
      const result = await host.launchAgent({ projectId, agentType, prompt })
      if (draft) {
        store.saveDelivery({
          ...draft,
          status: 'delivered',
          origin: 'launch',
          terminalHandle: result.terminalHandle,
          paneKey: result.paneKey,
          sessionId: result.sessionId,
          agentType,
          updatedAt: clock.now(),
        })
      }
      // The message goes out as the new agent's first prompt: 👍 on it; a bare /new gets 👌.
      await closePrompt(
        this.deps,
        event.messageId,
        draft?.sourceMessageId ?? event.replyToMessageId,
        prompt !== undefined ? REACTION.delivered : REACTION.done,
        this.s.launched(mdEscape(name), prompt !== undefined),
      )
      this.deps.onChange()
    } catch (err) {
      if (draft) delivery.cancel(draft.id)
      if (event.messageId !== null)
        await messenger.editText(event.messageId, {
          markdown: this.s.launchFailed(mdEscape(errorMessage(err))),
          buttons: [],
        })
    }
  }

  private async onResume(
    event: InboundAction,
    p: Record<string, unknown>,
    draft: StoredDelivery | null,
  ): Promise<void> {
    const { host, messenger, store } = this.deps
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : (draft?.sessionId ?? null)
    const target = sessionId ? store.getSession(sessionId) : null
    if (!target) return
    const label = mdEscape(agentLabel({ agentType: target.agentType, branch: target.branch }))
    if (!host.capabilities().resume) {
      if (event.messageId !== null)
        await messenger.editText(event.messageId, { markdown: this.s.resumeUnsupported, buttons: [] })
      return
    }
    const result = await host.resumeSession({
      sessionId: target.sessionId,
      agentType: target.agentType,
      paneKey: target.paneKey,
      terminalHandle: target.terminalHandle,
      incarnationId: target.incarnationId,
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      resumeRef: target.resumeRef,
    })
    if (!draft) {
      await closePrompt(
        this.deps,
        event.messageId,
        event.replyToMessageId,
        REACTION.done,
        this.s.resumed(label),
      )
      return
    }
    // A pending message waits for the resumed agent; until then the notice says what is going on.
    if (event.messageId !== null)
      await messenger.editText(event.messageId, { markdown: this.s.resumed(label), buttons: [] })
    this.background(() =>
      this.sendAfterResume(event.messageId, draft.id, target, result.terminalHandle, label),
    )
  }

  /**
   * Delivers a message that waited for a resumed agent once the agent reports in. A message the
   * user cancelled meanwhile stays cancelled; when the agent does not show up (or Orcagram stops
   * first), the notice says the message was not sent.
   */
  private async sendAfterResume(
    noticeId: number | null,
    deliveryId: string,
    target: StoredSession,
    terminalHandle: string | null,
    label: string,
  ): Promise<void> {
    const { sessions, delivery, store, messenger, logger, signal } = this.deps
    for (let i = 0; i < RESUME_POLLS && !signal.aborted; i++) {
      await sleep(RESUME_POLL_MS, signal)
      if (signal.aborted) break
      await sessions.refresh()
      const resumed = sessions
        .live(target.projectId ?? undefined)
        .find(
          (x) =>
            (terminalHandle !== null && x.terminalHandle === terminalHandle) ||
            x.sessionId === target.sessionId,
        )
      if (!resumed) continue
      if (delivery.target(deliveryId, resumed)) {
        await delivery.submit(deliveryId)
        this.deps.onChange()
      }
      return
    }
    // Still failed: nobody cancelled or redirected it meanwhile.
    if (store.getDelivery(deliveryId)?.status !== 'failed') return
    logger.warn('the resumed agent did not report in; its message was not sent', { deliveryId })
    if (noticeId !== null)
      await messenger
        .editText(noticeId, { markdown: this.s.resumeNoReport(label), buttons: [] })
        .catch(this.soft)
  }

  /** A button about a message that is no longer waiting (cancelled or sent meanwhile). */
  private async notWaiting(event: InboundAction): Promise<void> {
    if (event.messageId !== null)
      await this.deps.messenger
        .editText(event.messageId, { markdown: this.s.notWaiting, buttons: [] })
        .catch(this.soft)
  }
}
