import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  AskRequest,
  AskResult,
  HostEvent,
  Logger,
  NotifyRequest,
  NotifyResult,
  ProjectInfo,
  ProjectUpdate,
  SessionInfo,
  SyncReport,
  WaitingItem,
} from '@orcagram/shared'
import {
  AskRequestSchema,
  KeyedMutex,
  NotifyRequestSchema,
  OrcagramError,
  ProjectUpdateSchema,
  sleep,
} from '@orcagram/shared'
import type * as z from 'zod'
import { ActionRegistry } from './actions.js'
import { CommandHandler } from './commands.js'
import type { OrcagramConfig } from './config.js'
import { DashboardService } from './dashboard.js'
import { DeliveryService } from './delivery.js'
import { agentLabel, needsHuman } from './format/agents.js'
import { type Strings, strings } from './i18n.js'
import { InboundHandler } from './inbound.js'
import { MuteService } from './mute.js'
import { Notifier } from './notifier.js'
import type { AgentHost } from './ports/agent-host.js'
import type { InboundEvent, Messenger } from './ports/messenger.js'
import type { DeliveryStatus, Store, StoredProject } from './ports/store.js'
import { type Clock, systemClock, type Transcriber } from './ports/transcriber.js'
import { QuestionService } from './questions.js'
import { TurnRelay } from './relay.js'
import { type SessionChanges, SessionRegistry } from './sessions.js'
import { TopicService } from './topics.js'
import { collectWaiting, type ViewDeps } from './views.js'

export interface EngineOptions {
  host: AgentHost
  messenger: Messenger
  store: Store
  config: OrcagramConfig
  logger: Logger
  /**
   * Orcagram's own folder (`paths.home`: API token, secrets, database, config). Agents can never
   * send files from it, whatever the project or `files.allowedRoots` cover — except `inboxDir`.
   */
  orcagramHome: string
  /** Files received from Telegram (inside `orcagramHome`). */
  inboxDir: string
  clock?: Clock
  transcriber?: Transcriber | null
}

export interface EngineCounts {
  projects: number
  topics: number
  liveSessions: number
  working: number
  waiting: number
  idle: number
  pendingQuestions: number
  queuedMessages: number
}

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** Deliveries that are over: nothing is typed from them any more. (Their buttons expire within 7 days.) */
const FINISHED_DELIVERIES: readonly DeliveryStatus[] = [
  'delivered',
  'cancelled',
  'failed',
  'unknown',
  'draft',
]
/** States of an answer's terminal delivery that may still reach the agent or go back to get_reply. */
const PENDING_ANSWER: readonly DeliveryStatus[] = ['draft', 'queued', 'delivering', 'failed', 'unknown']

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input)
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`)
    throw new OrcagramError('invalid_request', issues.join('; '))
  }
  return result.data
}

/**
 * Orcagram's core: wires the services together and runs the background loops. Everything outside
 * (daemon, tests, demo) talks to the engine; the engine talks to the world only through its ports.
 */
export class Engine {
  readonly host: AgentHost
  readonly messenger: Messenger
  readonly store: Store
  readonly config: OrcagramConfig
  readonly logger: Logger
  readonly clock: Clock

  readonly topics: TopicService
  readonly sessions: SessionRegistry
  readonly actions: ActionRegistry
  readonly delivery: DeliveryService
  readonly questions: QuestionService
  readonly notifier: Notifier
  readonly relay: TurnRelay
  readonly mute: MuteService
  readonly dashboard: DashboardService
  readonly commands: CommandHandler
  readonly inbound: InboundHandler
  readonly views: ViewDeps

  private readonly inboxDir: string
  private readonly orcagramHome: string
  private readonly updateQueue = new KeyedMutex()
  private readonly inflight = new Set<Promise<unknown>>()
  private readonly abort = new AbortController()
  private loops: Promise<void>[] = []
  private tickRequested = false
  private started = false

  constructor(options: EngineOptions) {
    this.host = options.host
    this.messenger = options.messenger
    this.store = options.store
    this.config = options.config
    this.logger = options.logger
    this.clock = options.clock ?? systemClock
    this.inboxDir = options.inboxDir
    this.orcagramHome = options.orcagramHome
    const s = (): Strings => strings(this.config.locale)
    const base = { store: this.store, clock: this.clock, logger: this.logger }
    const onChange = () => this.dashboard.request()

    this.topics = new TopicService({
      ...base,
      messenger: this.messenger,
      host: this.host,
      config: this.config,
      signal: this.abort.signal,
      onProjectIdChanged: (from, to) => {
        this.mute.changeProjectId(from, to)
        this.relay.changeProjectId(from, to)
      },
    })
    this.sessions = new SessionRegistry({
      ...base,
      host: this.host,
      onChanges: (changes) => this.onSessionChanges(changes),
    })
    this.actions = new ActionRegistry({
      store: this.store,
      clock: this.clock,
      ttlSec: () => this.config.security.actionTtlSec,
    })
    this.mute = new MuteService({ store: this.store, clock: this.clock })
    this.delivery = new DeliveryService({
      ...base,
      host: this.host,
      messenger: this.messenger,
      config: this.config,
      strings: s,
      actions: this.actions,
      sessions: this.sessions,
    })
    this.questions = new QuestionService({
      ...base,
      messenger: this.messenger,
      delivery: this.delivery,
      strings: s,
      questionTtlSec: () => this.config.security.actionTtlSec,
    })
    this.notifier = new Notifier({
      ...base,
      host: this.host,
      messenger: this.messenger,
      config: this.config,
      strings: s,
      topics: this.topics,
      actions: this.actions,
      sessions: this.sessions,
      questions: this.questions,
      isMuted: (projectId) => this.mute.isMuted(projectId),
      sharedFileRoots: () => this.sharedFileRoots(),
      orcagram: { home: this.orcagramHome, inbox: this.inboxDir },
    })
    this.relay = new TurnRelay({
      ...base,
      host: this.host,
      notifier: this.notifier,
      config: this.config,
      strings: s,
    })
    this.views = { store: this.store, messenger: this.messenger, strings: s, now: () => this.clock.now() }
    this.dashboard = new DashboardService({
      ...base,
      messenger: this.messenger,
      config: this.config,
      strings: s,
      views: this.views,
    })
    this.commands = new CommandHandler({
      ...base,
      host: this.host,
      messenger: this.messenger,
      strings: s,
      topics: this.topics,
      sessions: this.sessions,
      delivery: this.delivery,
      actions: this.actions,
      dashboard: this.dashboard,
      mute: this.mute,
      relay: this.relay,
      views: this.views,
      routing: () => this.inbound,
      onChange,
    })
    this.inbound = new InboundHandler({
      ...base,
      host: this.host,
      messenger: this.messenger,
      config: this.config,
      strings: s,
      topics: this.topics,
      sessions: this.sessions,
      delivery: this.delivery,
      questions: this.questions,
      actions: this.actions,
      commands: this.commands,
      transcriber: options.transcriber ?? null,
      inboxDir: this.inboxDir,
      signal: this.abort.signal,
      onChange,
    })
  }

  get strings(): Strings {
    return strings(this.config.locale)
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────────────────

  /**
   * Starts the engine. Stopped meanwhile (`stop`), it goes no further than the step under way: no
   * Orca call, topic or delivery after that.
   */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    const { signal } = this.abort
    const probe = await this.messenger.probe().catch((err) => {
      this.logger.warn('messenger probe failed', { err })
      return null
    })
    if (signal.aborted) return
    this.commands.setBotUsername(probe?.botUsername ?? null)
    await this.delivery.recoverInterrupted()
    if (signal.aborted) return
    await this.sync().catch((err) => this.logger.warn('initial sync failed', { err }))
    if (signal.aborted) return
    await this.tick()
    if (signal.aborted) return
    this.loops = [
      this.loop(
        () => this.config.host.pollIntervalMs,
        () => this.tick(),
      ),
      this.loop(
        // After a Telegram rate limit, continue as soon as it allows instead of a full interval.
        () => {
          const resumeAt = this.topics.resumeAt()
          return resumeAt === null
            ? this.config.host.projectSyncIntervalMs
            : Math.max(1_000, resumeAt - this.clock.now() + 1_000)
        },
        async () => {
          await this.sync()
        },
      ),
      this.loop(
        () => HOUR,
        () => this.housekeeping(),
      ),
    ]
    this.dashboard.request()
    this.logger.info('engine started')
  }

  async stop(): Promise<void> {
    this.abort.abort()
    this.dashboard.stop()
    await Promise.allSettled(this.loops)
    while (this.inflight.size) await Promise.allSettled([...this.inflight])
    await this.inbound.idle()
    this.logger.info('engine stopped')
  }

  /**
   * Folders every agent may send files from: the user's temp folder (`os.tmpdir()`, per user on
   * macOS; the shared `/tmp` of other users is not one), Orcagram's inbox (files received from
   * Telegram) and the folders the user allowed in `files.allowedRoots`.
   */
  private sharedFileRoots(): string[] {
    const home = os.homedir()
    const expand = (p: string) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p)
    return [
      os.tmpdir(),
      this.inboxDir,
      ...this.config.files.allowedRoots.map(expand).filter((p) => path.isAbsolute(p)),
    ]
  }

  /** Runs `fn` every `interval()` ms, never overlapping itself; stops with the engine. */
  private async loop(interval: () => number, fn: () => Promise<void>): Promise<void> {
    const signal = this.abort.signal
    while (!signal.aborted) {
      await sleep(interval(), signal)
      if (signal.aborted) break
      await fn().catch((err) => this.logger.error('background loop failed', { err }))
    }
  }

  /**
   * One polling round: refresh sessions, hand waiting answers to sessions that appeared, retry
   * unposted turns, expire questions, push the queue.
   */
  async tick(): Promise<void> {
    this.tickRequested = false
    const { signal } = this.abort
    if (signal.aborted) return
    await this.sessions.refresh()
    if (signal.aborted) return
    await this.questions.adoptAnswers()
    if (signal.aborted) return
    this.track(this.relay.retry())
    const expired = await this.questions.expire()
    if (signal.aborted) return
    if (this.store.listDeliveries({ status: ['queued'] }).length > 0) await this.delivery.flush()
    if (expired.length > 0) this.dashboard.request()
  }

  /** What every session refresh found, whoever asked for it: the relay and the board hear of it once. */
  private onSessionChanges(changes: SessionChanges): void {
    const { turnEnded, spoke, baseline, ended } = changes
    if (turnEnded.length || spoke.length || baseline.length || ended.length)
      this.track(this.relay.observe({ ended: [...turnEnded, ...spoke], baseline, gone: ended }))
    if (changes.changed) this.dashboard.request()
  }

  /** Schedules an extra polling round soon (used when a bridge pushes events). */
  private requestTick(): void {
    if (this.tickRequested || this.abort.signal.aborted) return
    this.tickRequested = true
    this.track(
      sleep(300, this.abort.signal).then(() => (this.abort.signal.aborted ? undefined : this.tick())),
    )
  }

  private track(p: Promise<unknown>): void {
    const tracked = p
      .catch((err) => this.logger.error('background task failed', { err }))
      .finally(() => this.inflight.delete(tracked))
    this.inflight.add(tracked)
  }

  async housekeeping(): Promise<void> {
    const now = this.clock.now()
    this.store.pruneActions(now - 7 * DAY)
    this.store.pruneProcessedUpdates(now - 7 * DAY)
    this.pruneHistory(now - this.config.history.retentionDays * DAY)
    const retentionMs = this.config.attachments.retentionDays * DAY
    for (const dir of [this.inboxDir, path.join(this.inboxDir, 'voice')]) {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw err
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.name === 'voice' && dir === this.inboxDir) continue
        const stat = fs.statSync(full)
        if (now - stat.mtimeMs > retentionMs) fs.rmSync(full, { recursive: true, force: true })
      }
    }
  }

  /** Drops finished history older than `before`, and state entries that point at nothing live. */
  private pruneHistory(before: number): void {
    const { store } = this
    const pruned = {
      deliveries: store.pruneDeliveries(before, FINISHED_DELIVERIES),
      notifications: store.pruneNotifications(before),
      bindings: store.pruneBindings(before),
      sessions: store.pruneSessions(before),
    }
    const unless = (prefix: string, keep: (value: string, id: string) => boolean) => {
      for (const key of store.listStateKeys(prefix)) {
        const value = store.getState<string>(key)
        if (value === null || !keep(value, key.slice(prefix.length))) store.setState(key, null)
      }
    }
    // A "send the corrected text" prompt counts while its voice message is still a draft.
    unless('voiceEdit:', (draftId) => store.getDelivery(draftId)?.status === 'draft')
    // An answer on its way to the terminal counts until it is typed or dropped.
    unless('answerDelivery:', (deliveryId) => {
      const status = store.getDelivery(deliveryId)?.status
      return status !== undefined && PENDING_ANSWER.includes(status)
    })
    // What was relayed from a session counts while the session lives.
    for (const prefix of ['relay:last:', 'relay:open:'])
      unless(prefix, (_value, sessionId) => store.getSession(sessionId)?.live === true)
    this.logger.debug('history pruned', pruned)
  }

  // ── inbound ──────────────────────────────────────────────────────────────────────────────

  /**
   * Accepts one update from the messenger. Updates of one topic are handled in order; buttons
   * are handled right away so the client spinner stops quickly. Returns when the work is queued.
   */
  dispatch(event: InboundEvent): void {
    if (!this.store.markUpdateProcessed(event.updateId, this.clock.now())) return
    const key = event.kind === 'action' ? `action:${event.messageId ?? 0}` : `thread:${event.threadId ?? 0}`
    this.track(this.updateQueue.run(key, () => this.inbound.handle(event)))
  }

  /** Waits until every dispatched update has been handled (tests, shutdown). */
  async settle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight])
    await this.inbound.idle()
  }

  ingestHostEvents(events: HostEvent[]): void {
    this.host.ingestEvents?.(events)
    if (
      events.some(
        (e) =>
          e.type === 'projects.changed' || e.type === 'workspace.created' || e.type === 'workspace.removed',
      )
    ) {
      this.track(this.sync())
    }
    this.requestTick()
  }

  // ── API surface ──────────────────────────────────────────────────────────────────────────

  async notify(input: NotifyRequest): Promise<NotifyResult> {
    const result = await this.notifier.notify(parse(NotifyRequestSchema, input))
    this.dashboard.request()
    return result
  }

  async ask(input: AskRequest, signal?: AbortSignal): Promise<AskResult> {
    const req = parse(AskRequestSchema, input)
    const result = await this.notifier.ask(req, signal)
    this.dashboard.request()
    return result
  }

  async getReply(questionId: string, waitSec: number, signal?: AbortSignal): Promise<AskResult> {
    const n = await this.questions.wait(questionId, Math.max(0, Math.min(waitSec, 3600)), signal)
    const first = n.messageIds[0]
    return {
      ...this.questions.result(n),
      link: first !== undefined ? this.messenger.messageLink(first, n.threadId) : null,
    }
  }

  async cancelQuestion(questionId: string): Promise<AskResult> {
    const n = this.questions.cancel(questionId)
    const first = n.messageIds[0]
    const carrier = this.questions.buttonMessage(n)
    if (carrier !== null)
      await this.messenger
        .setButtons(carrier, null)
        .catch((err) => this.logger.debug('button removal failed', { err }))
    this.dashboard.request()
    return {
      ...this.questions.result(n),
      link: first !== undefined ? this.messenger.messageLink(first, n.threadId) : null,
    }
  }

  sync(): Promise<SyncReport> {
    return this.topics.sync().then((report) => {
      this.dashboard.request()
      return report
    })
  }

  waiting(): WaitingItem[] {
    return collectWaiting(this.views)
  }

  listSessions(options: { all?: boolean } = {}): SessionInfo[] {
    const sessions = options.all ? this.store.listSessions() : this.store.listSessions({ live: true })
    const questions = this.store.listOpenQuestions()
    const queued = this.store.listDeliveries({ status: ['queued'] })
    return sessions.map((s) => {
      const project = s.projectId ? this.store.getProject(s.projectId) : null
      return {
        sessionId: s.sessionId,
        agentType: s.agentType,
        agentLabel: agentLabel({ agentType: s.agentType, branch: s.branch }),
        kind: s.kind,
        state: s.state,
        live: s.live,
        projectId: s.projectId,
        projectName: project?.name ?? null,
        branch: s.branch,
        workspace: s.workspaceName,
        title: s.title,
        terminalHandle: s.terminalHandle,
        updatedAt: s.lastSeenAt,
        pendingQuestions: questions.filter((q) => q.sessionId === s.sessionId).length,
        queuedMessages: queued.filter((d) => d.sessionId === s.sessionId).length,
      }
    })
  }

  private projectInfo(p: StoredProject): ProjectInfo {
    return {
      id: p.id,
      name: p.name,
      mode: p.mode,
      removed: p.removed,
      threadId: p.threadId,
      topicTitle: p.topicTitle,
      topicTitleLocked: p.topicTitleLocked,
      link: p.threadId !== null ? this.messenger.threadLink(p.threadId) : null,
      liveSessions: this.store.listSessions({ live: true, projectId: p.id }).length,
    }
  }

  listProjects(): ProjectInfo[] {
    return this.store
      .listProjects()
      .sort((a, b) => Number(a.removed) - Number(b.removed) || a.name.localeCompare(b.name))
      .map((p) => this.projectInfo(p))
  }

  async updateProject(projectId: string, input: ProjectUpdate): Promise<ProjectInfo> {
    const update = parse(ProjectUpdateSchema, input)
    const project = this.store.getProject(projectId)
    if (!project) throw new OrcagramError('not_found', `Unknown project ${projectId}`)
    let next: StoredProject = { ...project }
    if (update.mode !== undefined) next = { ...next, userMode: update.mode }
    if (update.emoji !== undefined) next = { ...next, emoji: update.emoji }
    next.mode = this.topics.resolveMode(next.id, next.name, next)
    this.store.saveProject(next)
    if (update.threadId !== undefined)
      next = this.topics.bindThread(projectId, update.threadId, update.topicTitle ?? null)
    if (next.mode === 'topic' && next.threadId === null) await this.topics.ensureTopic(projectId)
    const current = this.store.getProject(projectId) ?? next
    if (update.topicTitle !== undefined && current.threadId !== null && update.threadId === undefined) {
      await this.messenger.renameThread(current.threadId, update.topicTitle)
      this.store.saveProject({ ...current, topicTitle: update.topicTitle, topicTitleLocked: true })
    } else if (update.emoji !== undefined && current.threadId !== null && !current.topicTitleLocked) {
      const title = this.topics.titleFor(current, this.topics.isDuplicateName(current.name))
      await this.messenger.renameThread(current.threadId, title)
      this.store.saveProject({ ...current, topicTitle: title })
    }
    this.dashboard.request()
    return this.projectInfo(this.store.getProject(projectId) ?? current)
  }

  counts(): EngineCounts {
    const projects = this.store.listProjects().filter((p) => !p.removed)
    const live = this.store.listSessions({ live: true })
    const questions = this.store.listOpenQuestions()
    const withQuestion = new Set(questions.map((q) => q.sessionId))
    let working = 0
    let waiting = 0
    let idle = 0
    for (const s of live) {
      if (needsHuman(s.state) || withQuestion.has(s.sessionId)) waiting++
      else if (s.state === 'working') working++
      else idle++
    }
    return {
      projects: projects.length,
      topics: projects.filter((p) => p.threadId !== null).length,
      liveSessions: live.length,
      working,
      waiting,
      idle,
      pendingQuestions: questions.length,
      queuedMessages: this.store.listDeliveries({ status: ['queued'] }).length,
    }
  }

  mutedUntil(): number | null {
    return this.mute.mutedUntil(null)
  }
}
