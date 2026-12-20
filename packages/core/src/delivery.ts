import type { Logger } from '@orcagram/shared'
import { errorMessage, KeyedMutex, newId, stripControlChars } from '@orcagram/shared'
import type { ActionRegistry } from './actions.js'
import type { OrcagramConfig } from './config.js'
import { agentLabel } from './format/agents.js'
import { mdEscape } from './format/markdown.js'
import type { Strings } from './i18n.js'
import type { AgentHost, DeliveryReceipt, HostSession, TerminalRef } from './ports/agent-host.js'
import type { ButtonRows, Messenger } from './ports/messenger.js'
import type { DeliveryOrigin, DeliveryStatus, Store, StoredDelivery, StoredSession } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'
import { type SessionRegistry, toBinding } from './sessions.js'

export type QueueReason = 'busy' | 'dialog' | 'host_unavailable' | 'answer_pickup'

export type DeliveryOutcome =
  | { status: 'delivered'; receipt: DeliveryReceipt }
  | { status: 'queued'; reason: QueueReason }
  | { status: 'session_gone'; reason: 'ended' | 'replaced' }
  | { status: 'failed'; reason: string }
  | { status: 'skipped' }

/**
 * Orcagram confirms with reactions, never with messages: the message that asked for something — the
 * user's message or command, or the card whose button was pressed — shows how it went.
 */
export const REACTION = {
  received: '👀',
  queued: '✍',
  delivered: '👍',
  done: '👌',
  cancelled: '🙊',
  failed: '🤷',
} as const

/** Seconds a `get_reply` caller gets to pick up an answer before it is typed into the terminal. */
const ANSWER_PICKUP_GRACE_MS = 15_000

/** States a delivery can still be (re)targeted or cancelled from: nothing has been typed yet. */
const OPEN_STATES: readonly DeliveryStatus[] = ['draft', 'queued', 'failed', 'unknown']

export interface DeliveryDeps {
  host: AgentHost
  store: Store
  messenger: Messenger
  config: OrcagramConfig
  logger: Logger
  clock: Clock
  strings: () => Strings
  actions: ActionRegistry
  sessions: SessionRegistry
}

/** A terminal known before the agent session in it is (an agent on its first turn). */
export interface DraftTerminal {
  paneKey: string | null
  terminalHandle: string | null
  incarnationId: string | null
  /** The agent expected there, when known. */
  agentType: string | null
}

export interface DraftInput {
  origin: DeliveryOrigin
  text: string
  files?: string[]
  threadId: number | null
  sourceMessageId: number | null
  replyToMessageId?: number | null
  notificationId?: string | null
  projectId: string | null
  /** The terminal the draft is meant for while its session is not known yet. */
  terminal?: DraftTerminal | null
}

/**
 * Moves user messages into agent terminals. Every attempt re-verifies the target session with the
 * host first; nothing is ever typed into a pane whose agent has exited or changed.
 *
 * Status changes go through `transition`, which checks the stored state and writes in one
 * synchronous step. A cancel or retarget that lands while an attempt awaits the host therefore
 * always wins: the attempt finds the delivery changed and types nothing.
 */
export class DeliveryService {
  private readonly mutex = new KeyedMutex()

  constructor(private readonly deps: DeliveryDeps) {}

  createDraft(input: DraftInput): StoredDelivery {
    const now = this.deps.clock.now()
    const delivery: StoredDelivery = {
      id: newId(),
      status: 'draft',
      origin: input.origin,
      text: input.text,
      files: input.files ?? [],
      threadId: input.threadId,
      sourceMessageId: input.sourceMessageId,
      replyToMessageId: input.replyToMessageId ?? null,
      notificationId: input.notificationId ?? null,
      projectId: input.projectId,
      sessionId: null,
      agentType: input.terminal?.agentType ?? null,
      paneKey: input.terminal?.paneKey ?? null,
      terminalHandle: input.terminal?.terminalHandle ?? null,
      incarnationId: input.terminal?.incarnationId ?? null,
      reason: null,
      attempts: 0,
      hostRequestId: null,
      stages: [],
      statusMessageId: null,
      answeredAt: null,
      createdAt: now,
      updatedAt: now,
    }
    this.deps.store.saveDelivery(delivery)
    return delivery
  }

  /**
   * Points a draft (or a failed delivery being retargeted) at a session and queues it. Null when
   * the delivery was cancelled, delivered or is being typed right now.
   */
  target(deliveryId: string, session: StoredSession): StoredDelivery | null {
    return this.transition(deliveryId, OPEN_STATES, (d) => ({
      status: 'queued',
      sessionId: session.sessionId,
      agentType: session.agentType,
      paneKey: session.paneKey,
      terminalHandle: session.terminalHandle,
      incarnationId: session.incarnationId,
      projectId: d.projectId ?? session.projectId,
      reason: null,
    }))
  }

  /**
   * Turns a failed delivery back into a draft whose status message is `statusMessageId`, for the
   * user to aim it elsewhere. Null when it is no longer failed (cancelled or sent meanwhile).
   */
  reopen(deliveryId: string, statusMessageId: number | null): StoredDelivery | null {
    return this.transition(deliveryId, ['failed'], () => ({ status: 'draft', statusMessageId }))
  }

  /** Cancels a delivery unless it is already being typed or was delivered (then null). */
  cancel(deliveryId: string): StoredDelivery | null {
    return this.transition(deliveryId, OPEN_STATES, () => ({ status: 'cancelled' }))
  }

  /** Delivers a queued message now, or keeps it queued and tells the user why. */
  async submit(deliveryId: string, options: { interrupt?: boolean } = {}): Promise<DeliveryOutcome> {
    const d = this.deps.store.getDelivery(deliveryId)
    if (d?.status !== 'queued' || !d.sessionId) return { status: 'skipped' }
    const sessionId = d.sessionId
    if (options.interrupt) return this.mutex.run(sessionId, () => this.attempt(deliveryId, true))
    return this.mutex.run(sessionId, async () => {
      const outcomes = await this.drainSession(sessionId)
      return outcomes.get(deliveryId) ?? { status: 'queued', reason: 'busy' }
    })
  }

  /** Re-tries every queued delivery (called after state changes and on a timer). */
  async flush(): Promise<void> {
    const queued = this.deps.store.listDeliveries({ status: ['queued'] })
    const sessions = [...new Set(queued.map((d) => d.sessionId).filter((s): s is string => !!s))]
    for (const sessionId of sessions) {
      await this.mutex
        .run(sessionId, () => this.drainSession(sessionId))
        .catch((err) => {
          this.deps.logger.warn('queue flush failed', { sessionId, err })
        })
    }
  }

  /** After a crash: a delivery caught mid-send cannot be confirmed — say so instead of resending. */
  async recoverInterrupted(): Promise<void> {
    const { store, clock, logger } = this.deps
    for (const d of store.listDeliveries({ status: ['delivering'] })) {
      store.saveDelivery({ ...d, status: 'unknown', reason: 'interrupted', updatedAt: clock.now() })
      logger.warn('delivery interrupted by restart', { deliveryId: d.id })
      await this.notice(d, this.deps.strings().deliveryUnknown, null)
    }
  }

  // ── internals ────────────────────────────────────────────────────────────────────────────

  /**
   * Applies `patch` if the delivery is in one of `from` (and still aimed at `sessionId`, when
   * given), reading and writing without yielding in between. Null when it moved on meanwhile.
   */
  private transition(
    deliveryId: string,
    from: readonly DeliveryStatus[],
    patch: (current: StoredDelivery) => Partial<StoredDelivery>,
    sessionId?: string,
  ): StoredDelivery | null {
    const { store, clock } = this.deps
    const current = store.getDelivery(deliveryId)
    if (!current || !from.includes(current.status)) return null
    if (sessionId !== undefined && current.sessionId !== sessionId) return null
    const next: StoredDelivery = { ...current, ...patch(current), updatedAt: clock.now() }
    store.saveDelivery(next)
    return next
  }

  /**
   * Takes a queued delivery for typing: `queued → delivering`, in one synchronous step. An answer
   * to a question is handed over here too, so `get_reply` and the terminal never both receive it.
   */
  private claim(d: StoredDelivery, session: HostSession & { terminal: TerminalRef }): StoredDelivery | null {
    const { store, clock } = this.deps
    const current = store.getDelivery(d.id)
    if (current?.status !== 'queued' || current.sessionId !== d.sessionId) return null
    if (current.origin === 'answer' && current.notificationId) {
      const n = store.getNotification(current.notificationId)
      if (!n || n.answerConsumedAt !== null) {
        // `get_reply` returned the answer first.
        store.saveDelivery({
          ...current,
          status: 'cancelled',
          reason: 'answer_returned',
          updatedAt: clock.now(),
        })
        return null
      }
      store.saveNotification({ ...n, answerConsumedAt: clock.now(), answerConsumedVia: 'terminal' })
    }
    const delivering: StoredDelivery = {
      ...current,
      status: 'delivering',
      paneKey: session.terminal.paneKey,
      terminalHandle: session.terminal.handle,
      incarnationId: session.terminal.incarnationId,
      attempts: current.attempts + 1,
      updatedAt: clock.now(),
    }
    store.saveDelivery(delivering)
    return delivering
  }

  /** A claimed answer that could not be typed goes back to `get_reply`. */
  private releaseAnswer(d: StoredDelivery): void {
    if (d.origin !== 'answer' || !d.notificationId) return
    const { store } = this.deps
    const n = store.getNotification(d.notificationId)
    if (n?.answerConsumedVia === 'terminal')
      store.saveNotification({ ...n, answerConsumedAt: null, answerConsumedVia: null })
  }

  /** FIFO per session: stops at the first message that cannot go out yet. */
  private async drainSession(sessionId: string): Promise<Map<string, DeliveryOutcome>> {
    const outcomes = new Map<string, DeliveryOutcome>()
    const queue = this.deps.store
      .listDeliveries({ status: ['queued'], sessionId })
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const d of queue) {
      const outcome = await this.attempt(d.id, false)
      outcomes.set(d.id, outcome)
      if (outcome.status === 'queued') {
        // Everything behind it stays queued, in order, with the same reason.
        for (const rest of queue.slice(queue.indexOf(d) + 1)) {
          await this.markQueued(rest, outcome.reason)
          outcomes.set(rest.id, outcome)
        }
        break
      }
    }
    return outcomes
  }

  private gate(session: HostSession, d: StoredDelivery, interrupt: boolean): QueueReason | null {
    if (interrupt) return null
    if (d.origin === 'answer') {
      if (this.deps.clock.now() - d.createdAt < ANSWER_PICKUP_GRACE_MS) return 'answer_pickup'
      return session.state === 'done' ? null : 'busy'
    }
    if (session.state === 'blocked' || session.state === 'waiting') return 'dialog'
    if (
      session.state === 'working' &&
      !this.deps.host.capabilities().nativeQueueAgents.includes(session.agentType)
    )
      return 'busy'
    return null
  }

  private async attempt(deliveryId: string, interrupt: boolean): Promise<DeliveryOutcome> {
    const { store, host, clock, logger, sessions } = this.deps
    const d = store.getDelivery(deliveryId)
    if (d?.status !== 'queued' || !d.sessionId || !d.agentType) return { status: 'skipped' }

    const verdict = await host.verifySession(
      toBinding({
        sessionId: d.sessionId,
        agentType: d.agentType,
        paneKey: d.paneKey,
        terminalHandle: d.terminalHandle,
        incarnationId: d.incarnationId,
      }),
    )
    // Cancelled or pointed elsewhere while the host answered: this verdict is no longer about it.
    const fresh = store.getDelivery(deliveryId)
    if (fresh?.status !== 'queued' || fresh.sessionId !== d.sessionId) return { status: 'skipped' }

    if (verdict.status === 'unknown') {
      logger.warn('session verification unavailable', { deliveryId, reason: verdict.reason })
      await this.markQueued(fresh, 'host_unavailable')
      return { status: 'queued', reason: 'host_unavailable' }
    }
    if (verdict.status === 'ended' || verdict.status === 'replaced') {
      await this.sessionGone(fresh, verdict.status)
      return { status: 'session_gone', reason: verdict.status }
    }

    const session = verdict.session
    sessions.remember(session)
    const terminal = session.terminal
    if (session.kind !== 'terminal' || !terminal) {
      await this.fail(fresh, this.deps.strings().chatAgentUnsupported)
      return { status: 'failed', reason: 'chat agent' }
    }

    const reason = this.gate(session, fresh, interrupt)
    if (reason) {
      await this.markQueued(fresh, reason)
      return { status: 'queued', reason }
    }

    // Persist intent before the side effect: a crash now leaves `delivering`, never a silent resend.
    const delivering = this.claim(fresh, { ...session, terminal })
    if (!delivering) return { status: 'skipped' }

    let receipt: DeliveryReceipt
    try {
      receipt = await host.deliver({
        session,
        text: stripControlChars(delivering.text),
        interrupt,
        observeSec: this.deps.config.routing.observeSubmitSec,
      })
    } catch (err) {
      logger.error('delivery failed', { deliveryId, err })
      this.releaseAnswer(delivering)
      await this.fail(delivering, errorMessage(err))
      return { status: 'failed', reason: errorMessage(err) }
    }

    if (!receipt.accepted) {
      this.releaseAnswer(delivering)
      await this.fail(delivering, receipt.warnings.join('; ') || 'the terminal did not accept the input')
      return { status: 'failed', reason: 'not accepted' }
    }

    const delivered = this.transition(deliveryId, ['delivering'], () => ({
      status: 'delivered',
      hostRequestId: receipt.requestId,
      stages: receipt.stages,
      reason: null,
    }))
    if (!delivered) return { status: 'skipped' }
    if (delivered.sourceMessageId !== null) {
      // Replying to your own delivered message later reaches the same agent.
      store.saveBinding({
        messageId: delivered.sourceMessageId,
        threadId: delivered.threadId,
        kind: 'user_message',
        projectId: delivered.projectId ?? session.projectId,
        sessionId: session.sessionId,
        agentType: session.agentType,
        paneKey: terminal.paneKey,
        terminalHandle: terminal.handle,
        incarnationId: terminal.incarnationId,
        worktreeId: session.worktreeId,
        branch: session.branch,
        notificationId: null,
        replyMode: 'terminal',
        createdAt: clock.now(),
      })
    }
    store.audit({
      at: clock.now(),
      event: 'delivery.delivered',
      details: {
        deliveryId,
        sessionId: delivered.sessionId,
        origin: delivered.origin,
        stages: receipt.stages,
      },
    })
    if (delivered.sourceMessageId !== null) await this.react(delivered.sourceMessageId, REACTION.delivered)
    // The 👍 on the user's message (or the ✅ on the answered card) says it all: the bot's status
    // message — agent picker, queue notice — goes away instead of turning into a confirmation.
    if (delivering.statusMessageId !== null) await this.safeDelete(delivering.statusMessageId)
    return { status: 'delivered', receipt }
  }

  private async markQueued(d: StoredDelivery, reason: QueueReason): Promise<void> {
    const before = this.deps.store.getDelivery(d.id)
    const next = this.transition(d.id, ['queued'], () => ({ reason }), d.sessionId ?? undefined)
    if (!before || !next) return
    const current = before
    const firstNotice = current.reason !== reason
    if (!firstNotice || reason === 'answer_pickup' || current.origin === 'answer') return
    if (current.sourceMessageId !== null) await this.react(current.sourceMessageId, REACTION.queued)
    const s = this.deps.strings()
    const label = mdEscape(
      agentLabel({
        agentType: current.agentType,
        branch: this.deps.store.getSession(current.sessionId ?? '')?.branch ?? null,
      }),
    )
    const text =
      reason === 'busy' ? s.queuedBusy(label) : reason === 'dialog' ? s.queuedDialog(label) : s.queuedHostDown
    const group = this.deps.actions.group()
    const rows: ButtonRows = []
    if (reason !== 'host_unavailable' && this.deps.host.capabilities().interrupt) {
      rows.push([group.button('send_now', s.sendNow, { deliveryId: current.id })])
    }
    const second = [group.button('cancel_delivery', s.cancel, { deliveryId: current.id })]
    if (reason !== 'host_unavailable' && current.sessionId && this.deps.host.capabilities().readScreen) {
      second.unshift(
        group.button('command', s.showScreen, { command: 'screen', sessionId: current.sessionId }),
      )
    }
    rows.push(second)
    await this.notice(next, text, rows)
  }

  private async sessionGone(d: StoredDelivery, kind: 'ended' | 'replaced'): Promise<void> {
    const { store, clock, host } = this.deps
    const s = this.deps.strings()
    const failed = this.transition(
      d.id,
      ['queued'],
      () => ({ status: 'failed', reason: `session_${kind}` }),
      d.sessionId ?? undefined,
    )
    if (!failed) return
    store.audit({ at: clock.now(), event: 'delivery.session_gone', details: { deliveryId: d.id, kind } })
    if (d.sourceMessageId !== null) await this.react(d.sourceMessageId, REACTION.failed)
    const session = d.sessionId ? store.getSession(d.sessionId) : null
    const label = mdEscape(agentLabel({ agentType: d.agentType, branch: session?.branch ?? null }))
    if (d.origin === 'answer') {
      await this.notice(failed, kind === 'ended' ? s.sessionEnded(label) : s.sessionReplaced(label), null)
      return
    }
    const caps = host.capabilities()
    const group = this.deps.actions.group()
    const rows: ButtonRows = []
    const first = []
    if (caps.resume && d.sessionId) first.push(group.button('resume', s.resume, { deliveryId: d.id }))
    const others = this.deps.sessions
      .live(d.projectId ?? undefined)
      .filter((x) => x.sessionId !== d.sessionId)
    if (others.length > 0) first.push(group.button('retarget', s.otherAgent, { deliveryId: d.id }))
    if (first.length) rows.push(first)
    const second = []
    if (caps.launch && d.projectId) second.push(group.button('launch', s.newSession, { deliveryId: d.id }))
    second.push(group.button('cancel_delivery', s.cancel, { deliveryId: d.id }))
    rows.push(second)
    await this.notice(failed, kind === 'ended' ? s.sessionEnded(label) : s.sessionReplaced(label), rows)
  }

  private async fail(d: StoredDelivery, reason: string): Promise<void> {
    const failed = this.transition(d.id, ['queued', 'delivering'], () => ({ status: 'failed', reason }))
    if (!failed) return
    if (d.sourceMessageId !== null) await this.react(d.sourceMessageId, REACTION.failed)
    await this.notice(failed, this.deps.strings().deliveryFailed(mdEscape(reason)), null)
  }

  /** Shows (or updates) the bot's status message for a delivery, replying to the user's message. */
  private async notice(d: StoredDelivery, markdown: string, buttons: ButtonRows | null): Promise<void> {
    const { messenger, store, logger } = this.deps
    try {
      if (d.statusMessageId !== null) {
        await messenger.editText(d.statusMessageId, { markdown, buttons: buttons ?? [] })
        return
      }
      const [messageId] = await messenger.sendText(d.threadId, {
        markdown,
        buttons: buttons ?? undefined,
        replyTo: d.sourceMessageId ?? undefined,
        silent: true,
      })
      if (messageId !== undefined) {
        const latest = store.getDelivery(d.id) ?? d
        store.saveDelivery({ ...latest, statusMessageId: messageId })
      }
    } catch (err) {
      logger.warn('could not show delivery status', { deliveryId: d.id, err })
    }
  }

  private async safeDelete(messageId: number): Promise<void> {
    try {
      await this.deps.messenger.deleteMessage(messageId)
    } catch (err) {
      this.deps.logger.debug('status message delete failed', { messageId, err })
    }
  }

  private async react(messageId: number, emoji: string): Promise<void> {
    try {
      await this.deps.messenger.react(messageId, emoji)
    } catch (err) {
      this.deps.logger.debug('reaction failed', { messageId, err })
    }
  }
}
