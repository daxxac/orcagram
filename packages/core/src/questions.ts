import type { Answer, AskResult, Logger } from '@orcagram/shared'
import { OrcagramError } from '@orcagram/shared'
import { STATIC_ACTIONS } from './dashboard.js'
import type { DeliveryService, DraftTerminal } from './delivery.js'
import { mdEscape, plainSnippet } from './format/markdown.js'
import type { Strings } from './i18n.js'
import type { Messenger } from './ports/messenger.js'
import type { Store, StoredDelivery, StoredNotification, StoredSession } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'

export interface QuestionDeps {
  store: Store
  clock: Clock
  logger: Logger
  messenger: Messenger
  delivery: DeliveryService
  strings: () => Strings
  /** How long a question without its own expiry stays answerable: the lifetime of its buttons. */
  questionTtlSec: () => number
}

/**
 * Whether `s` is the agent that asked `n` from the terminal the answer `d` waits on: a session in
 * that terminal (the same process, when both are known), of the agent type the question came
 * from, that Orcagram first saw no earlier than the question. An agent that was there before, or
 * of another type, is someone else in the same pane. Without the asking agent's type nobody
 * qualifies: any agent in the pane could be someone else.
 */
function askedBy(d: StoredDelivery, n: StoredNotification, s: StoredSession): boolean {
  if (d.incarnationId !== null && s.incarnationId !== null && d.incarnationId !== s.incarnationId)
    return false // the terminal was restarted: another process
  const sameTerminal =
    (d.terminalHandle !== null && d.terminalHandle === s.terminalHandle) ||
    (d.paneKey !== null && d.paneKey === s.paneKey)
  return sameTerminal && d.agentType !== null && d.agentType === s.agentType && s.firstSeenAt >= n.createdAt
}

/**
 * Questions asked with `ask_user` / `orcagram ask`: the answer is returned to the caller instead
 * of being typed into the terminal. If nobody is waiting when the answer arrives, it is typed into
 * the agent once the agent is idle — an answer is never lost. It reaches the agent once: after it
 * was typed into the terminal, `get_reply` reports it answered without handing it out again.
 */
export class QuestionService {
  private readonly waiters = new Map<string, Set<() => void>>()

  constructor(private readonly deps: QuestionDeps) {}

  /**
   * What `ask_user` / `get_reply` report. An answer typed into the agent's terminal (or being typed
   * right now) already reached the agent there: it is `answered` with `answer: null`. Should typing
   * it fail, it is handed back and the next `get_reply` returns it.
   */
  result(n: StoredNotification): AskResult {
    const status = n.status === 'open' ? 'pending' : n.status === 'sent' ? 'pending' : n.status
    return {
      questionId: n.id,
      status,
      answer: n.answerConsumedVia === 'terminal' ? null : n.answer,
      messageIds: n.messageIds,
      link: null,
    }
  }

  /**
   * The message carrying the card's buttons. Notifications stored before Orcagram recorded it have
   * none: their buttons are left as they are.
   */
  buttonMessage(n: StoredNotification): number | null {
    return n.buttonMessageId ?? null
  }

  get(id: string): StoredNotification {
    const n = this.deps.store.getNotification(id)
    if (!n || (n.type !== 'question' && n.type !== 'approval'))
      throw new OrcagramError('not_found', `No question ${id}`)
    return n
  }

  /**
   * Waits up to `waitSec` for an answer. The answer is handed over (marked returned) only while
   * the caller still listens: after `signal` aborts it stays unclaimed, so it can still reach the
   * agent through its terminal.
   */
  async wait(id: string, waitSec: number, signal?: AbortSignal): Promise<StoredNotification> {
    let n = this.get(id)
    if (n.status === 'open' && waitSec > 0 && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const set = this.waiters.get(id) ?? new Set()
        this.waiters.set(id, set)
        const done = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', done)
          set.delete(done)
          if (set.size === 0) this.waiters.delete(id)
          resolve()
        }
        const timer = setTimeout(done, waitSec * 1000)
        set.add(done)
        signal?.addEventListener('abort', done, { once: true })
      })
      n = this.get(id)
    }
    if (signal?.aborted) return n
    if (n.status === 'answered' && n.answerConsumedAt === null) n = this.consume(n, 'returned')
    return n
  }

  hasWaiters(id: string): boolean {
    return (this.waiters.get(id)?.size ?? 0) > 0
  }

  /** Records an answer; returns null when the question was not open. */
  answer(notificationId: string, answer: Answer): StoredNotification | null {
    const { store, clock } = this.deps
    const n = store.getNotification(notificationId)
    if (n?.status !== 'open') return null
    const answered: StoredNotification = { ...n, status: 'answered', answer, answeredAt: clock.now() }
    store.saveNotification(answered)
    store.audit({
      at: clock.now(),
      event: 'question.answered',
      details: { notificationId, source: answer.source },
    })

    if (n.replyMode === 'return') {
      const waiting = this.hasWaiters(notificationId)
      for (const wake of [...(this.waiters.get(notificationId) ?? [])]) wake()
      // Nobody is blocked on get_reply: hand the answer to the agent when it is idle.
      if (!waiting) this.queueForTerminal(answered, answer)
    }
    return answered
  }

  /**
   * Queues an answer for the asking agent's terminal. When the question came from a terminal whose
   * agent session the host had not named yet (an agent on its first turn), the answer waits as a
   * draft aimed at that terminal until the session shows up (see `adoptAnswers`).
   */
  private queueForTerminal(n: StoredNotification, answer: Answer): void {
    const { store, delivery, logger } = this.deps
    const session = n.sessionId ? store.getSession(n.sessionId) : null
    const terminal = session ? null : this.terminalOf(n)
    if (!session && !terminal) {
      logger.info('answer kept for get_reply: the question names no agent terminal', {
        notificationId: n.id,
      })
      return
    }
    const draft = delivery.createDraft({
      origin: 'answer',
      text: this.answerText(n, answer),
      threadId: n.threadId,
      sourceMessageId: null,
      notificationId: n.id,
      projectId: n.projectId,
      terminal,
    })
    if (session) delivery.target(draft.id, session)
    store.setState(`answerDelivery:${n.id}`, draft.id)
    logger.info(session ? 'answer queued for terminal pickup' : 'answer waits for the agent session', {
      notificationId: n.id,
      deliveryId: draft.id,
    })
  }

  /** The terminal the question was asked from, as recorded on its card's binding. */
  private terminalOf(n: StoredNotification): DraftTerminal | null {
    const first = n.messageIds[0]
    const binding = first !== undefined ? this.deps.store.getBinding(first) : null
    if (!binding || (binding.paneKey === null && binding.terminalHandle === null)) return null
    return {
      paneKey: binding.paneKey,
      terminalHandle: binding.terminalHandle,
      incarnationId: binding.incarnationId,
      agentType: binding.agentType,
    }
  }

  /** Until when a question can be answered: its own expiry, else the lifetime of its buttons. */
  private answerableUntil(n: StoredNotification): number {
    return n.expiresAt ?? n.createdAt + this.deps.questionTtlSec() * 1000
  }

  private answerText(n: StoredNotification, answer: Answer): string {
    const s = this.deps.strings()
    const subject = n.title ?? plainSnippet(n.body, 70)
    const files = answer.files.length
      ? `\n\n${s.attachedFiles}\n${answer.files.map((f) => `- ${f}`).join('\n')}`
      : ''
    return `${s.replyPrefix(plainSnippet(subject, 70))}\n${answer.text}${files}`
  }

  /**
   * Aims answers that wait for their agent's session (see `queueForTerminal`) at the session of the
   * agent that asked, once it shows up in its terminal, and records that session on the question.
   * An answer that cannot reach it is dropped, and the user is told in the question's topic: one
   * whose question is past its lifetime, or one from an agent of unknown type (whose session Orca
   * had not named either, else the answer would have gone to that session directly). Typed later or
   * at a guess, it could reach another agent in the same pane.
   */
  async adoptAnswers(): Promise<void> {
    const { store, delivery, logger, clock } = this.deps
    const waiting = store
      .listDeliveries({ status: ['draft'] })
      .filter((d) => d.origin === 'answer' && d.sessionId === null)
    if (waiting.length === 0) return
    const live = store.listSessions({ live: true }).filter((s) => s.kind === 'terminal')
    for (const d of waiting) {
      const n = d.notificationId ? store.getNotification(d.notificationId) : null
      if (!n) {
        delivery.cancel(d.id)
        continue
      }
      const undeliverable = d.agentType === null || clock.now() > this.answerableUntil(n)
      const session = undeliverable ? undefined : live.find((s) => askedBy(d, n, s))
      if (session) {
        if (!delivery.target(d.id, session)) continue
        if (n.sessionId === null) store.saveNotification({ ...n, sessionId: session.sessionId })
        logger.info('answer aimed at the session that appeared in its terminal', {
          deliveryId: d.id,
          sessionId: session.sessionId,
        })
      } else if (undeliverable && delivery.cancel(d.id)) {
        store.setState(`answerDelivery:${n.id}`, null)
        logger.info('answer dropped: the agent that asked cannot be found', {
          notificationId: n.id,
          agentType: d.agentType,
        })
        await this.tellUndelivered(n)
      }
    }
  }

  private async tellUndelivered(n: StoredNotification): Promise<void> {
    const subject = mdEscape(plainSnippet(n.title ?? n.body, 70))
    await this.deps.messenger
      .sendText(n.threadId, {
        markdown: this.deps.strings().answerUndelivered(subject),
        replyTo: n.messageIds[0],
      })
      .catch((err) =>
        this.deps.logger.warn('could not say the answer was dropped', { notificationId: n.id, err }),
      )
  }

  consume(n: StoredNotification, via: 'returned' | 'terminal'): StoredNotification {
    const { store, clock, delivery } = this.deps
    const consumed: StoredNotification = { ...n, answerConsumedAt: clock.now(), answerConsumedVia: via }
    store.saveNotification(consumed)
    if (via === 'returned') {
      const pending = store.getState<string>(`answerDelivery:${n.id}`)
      if (pending) {
        delivery.cancel(pending)
        store.setState(`answerDelivery:${n.id}`, null)
      }
    }
    return consumed
  }

  cancel(id: string): StoredNotification {
    const n = this.get(id)
    if (n.status !== 'open') return n
    const cancelled: StoredNotification = { ...n, status: 'cancelled' }
    this.deps.store.saveNotification(cancelled)
    for (const wake of [...(this.waiters.get(id) ?? [])]) wake()
    return cancelled
  }

  /** Closes questions past their expiry; their cards say so instead of offering buttons. */
  async expire(): Promise<StoredNotification[]> {
    const { store, clock, messenger, logger } = this.deps
    const now = clock.now()
    const expired: StoredNotification[] = []
    for (const n of store.listOpenQuestions()) {
      if (n.expiresAt !== null && n.expiresAt < now) {
        const next: StoredNotification = { ...n, status: 'expired' }
        store.saveNotification(next)
        for (const wake of [...(this.waiters.get(n.id) ?? [])]) wake()
        expired.push(next)
      }
    }
    const label = this.deps.strings().questionExpired
    for (const n of expired) {
      const carrier = this.buttonMessage(n)
      if (carrier === null) continue
      await messenger
        .setButtons(carrier, [[{ text: label, data: STATIC_ACTIONS.chosen }]])
        .catch((err) => logger.debug('could not mark the expired question', { notificationId: n.id, err }))
    }
    return expired
  }
}
