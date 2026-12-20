import type { Logger } from '@orcagram/shared'
import { errorMessage, isOrcagramError, redactSecrets, sha256, truncate } from '@orcagram/shared'
import type { OrcagramConfig } from './config.js'
import { mdEscape } from './format/markdown.js'
import type { Strings } from './i18n.js'
import type { Notifier, Posted } from './notifier.js'
import type { AgentHost, TranscriptEntry } from './ports/agent-host.js'
import type { Store, StoredDelivery, StoredSession } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'

/** Newest transcript entries asked for when a turn ends (the most Orca returns). */
const READ_LIMIT = 100
/** How long a message from Telegram waits for the turn that answers it. */
const PENDING_MS = 12 * 60 * 60 * 1000
/** Characters of a prompt typed in the terminal quoted above a mirrored answer. */
const PROMPT_QUOTE = 300
/** Leading characters that identify a typed message in a transcript, however the agent stored the rest. */
const MATCH_PREFIX = 120
/**
 * Leading characters of an answer that, with the prompts, identify a turn. A host may give a long
 * answer cut in one read and whole in the next (Orca's transcripts carry the first 1200 characters
 * of a text), so the rest of it cannot tell turns apart.
 */
const ANSWER_ID_CHARS = 1000

const MIRROR_ALL = 'mirror:*'

/** Posts that failed are tried again this many times in all, waiting 5 s, 10 s, 20 s, … between. */
const RETRY_ATTEMPTS = 6
const RETRY_BASE_MS = 5_000

/**
 * Failures that trying again cannot fix: the topic or message is gone, the bot may not post there,
 * or Telegram refused the request itself (400).
 */
function permanent(err: unknown): boolean {
  if (!isOrcagramError(err)) return false
  if (['not_found', 'forbidden', 'unauthorized', 'invalid_request', 'too_large'].includes(err.code))
    return true
  return err.code === 'messenger_error' && err.details?.code === 400
}

/** A post to try again, and when. */
interface Retry {
  sessionId: string
  attempts: number
  nextAt: number
}

/** A finished turn that could not be posted: its session is looked at again. */
interface Unposted extends Retry {
  firstLook: boolean
  /** The turn that failed (null: its transcript could not be read); its attempts count only for it. */
  turnId: string | null
}

/**
 * How a look at a session went: `settled` — nothing (more) to post; `working` — the agent took up
 * a new turn, which `observe` hears about when it ends; `unreadable` — the transcript could not be
 * read; `failed` — the post failed, and its retry is scheduled or given up on.
 */
type Look = 'settled' | 'working' | 'unreadable' | 'failed'

/** A posted answer whose text was cut short: the rest is posted after the parts that went out. */
interface Unfinished extends Retry {
  markdown: string
}

/** Orca's transcripts show text pasted into a prompt wrapped in a `pasted_content` tag. */
const PASTE_TAG = /<\/?pasted_content\b[^>]*>/g

export interface TurnRelayDeps {
  host: AgentHost
  store: Store
  notifier: Notifier
  config: OrcagramConfig
  strings: () => Strings
  logger: Logger
  clock: Clock
}

/** The latest turn of a transcript that ended on the agent's words. */
export interface FinishedTurn {
  /**
   * Index of the turn's first entry; null when the turn may have begun before the transcript
   * window (the window opens inside it, not on a prompt or right after the previous turn's words).
   */
  start: number | null
  /** What the user said during the turn, oldest first. */
  prompts: string[]
  answer: string
  /** The host gave only the start of the answer. */
  clipped: boolean
}

/** Reads the latest turn off a transcript whose last turn has ended; null if it ended without words. */
export function finishedTurn(entries: readonly TranscriptEntry[]): FinishedTurn | null {
  const last = entries.at(-1)
  if (last?.role !== 'assistant' || !last.text.trim()) return null
  const turn = (start: number | null, prompts: string[]) => ({
    start,
    prompts,
    answer: last.text,
    clipped: last.clipped,
  })
  const prompts: string[] = []
  for (let i = entries.length - 2; i >= 0; i--) {
    const e = entries[i]!
    if (e.role === 'user') prompts.unshift(e.text)
    // Words right before a user message ended the turn before this one.
    else if (e.role === 'assistant' && e.text.trim() && entries[i + 1]?.role === 'user')
      return turn(i + 1, prompts)
  }
  // No earlier turn in view: the window starts on this turn. Only a prompt there shows it began
  // there; the transcript's first entries otherwise belong to a turn begun before the window.
  return turn(entries[0]?.role === 'user' ? 0 : null, prompts)
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** A prompt as the user wrote it, for quoting: pasted text without its wrapper. */
function readable(prompt: string): string {
  return normalize(prompt.replace(PASTE_TAG, ' '))
}

/** Whether the typed message is among `texts` (the user's messages of a transcript). */
function typedIn(texts: readonly string[], typed: string): boolean {
  const head = normalize(typed).slice(0, MATCH_PREFIX)
  return head.length > 0 && texts.some((t) => normalize(t).includes(head))
}

/**
 * Brings agents' answers back to Telegram, read from the agent's own transcript when its turn ends
 * (never from the terminal screen):
 *
 * - a message the user sent from Telegram is answered there: the agent's final words of the turn
 *   that took the message are posted as a reply to it;
 * - with mirroring on, every other finished turn is posted too, silently, with the prompt typed in
 *   the terminal quoted above the answer.
 *
 * Posts are bound to the agent's session like any card, so replying to one continues the
 * conversation. Each session's last turn is remembered, so a turn is posted once.
 */
export class TurnRelay {
  private queue: Promise<void> = Promise.resolve()
  /** By session: the latest turn could not be posted. */
  private readonly unposted = new Map<string, Unposted>()
  /** By notification: an answer posted only in part. */
  private readonly unfinished = new Map<string, Unfinished>()

  constructor(private readonly deps: TurnRelayDeps) {}

  /** Whether finished turns of the project are mirrored (`/mirror`, else the configuration). */
  mirrorOn(projectId: string | null): boolean {
    const { store, config } = this.deps
    if (projectId) {
      const own = store.getState<boolean>(`mirror:${projectId}`)
      if (own !== null) return own
    }
    return store.getState<boolean>(MIRROR_ALL) ?? config.relay.mirror
  }

  /** `/mirror on|off`: for one project, or (projectId null) for every project without its own. */
  setMirror(projectId: string | null, on: boolean): void {
    this.deps.store.setState(projectId ? `mirror:${projectId}` : MIRROR_ALL, on)
  }

  /**
   * Looks at sessions the registry saw finish a turn (`turnEnded`) or saw at rest for the first time
   * (`baseline`: their last turn is not news, but it may still answer a message from Telegram).
   * Runs one batch at a time.
   */
  observe(batch: {
    turnEnded: StoredSession[]
    baseline: StoredSession[]
    gone: StoredSession[]
  }): Promise<void> {
    const run = async () => {
      for (const s of batch.gone) {
        this.deps.store.setState(`relay:last:${s.sessionId}`, null)
        this.unposted.delete(s.sessionId)
      }
      for (const s of batch.baseline) await this.check(s, true)
      for (const s of batch.turnEnded) await this.check(s, false)
    }
    return this.enqueue(run)
  }

  /**
   * Tries again, when their time has come, posts that failed: a turn not posted at all, or the rest
   * of an answer cut short. Called on every poll; each post is tried `RETRY_ATTEMPTS` times at
   * most, with growing pauses, and not again after a failure retrying cannot fix.
   */
  retry(): Promise<void> {
    const now = this.deps.clock.now()
    const unposted = [...this.unposted.values()].filter((r) => r.nextAt <= now)
    const unfinished = [...this.unfinished].filter(([, r]) => r.nextAt <= now)
    if (unposted.length === 0 && unfinished.length === 0) return Promise.resolve()
    return this.enqueue(async () => {
      for (const r of unposted) {
        if (this.unposted.get(r.sessionId) !== r) continue // settled meanwhile
        const session = this.deps.store.getSession(r.sessionId)
        const look = session?.live ? await this.check(session, r.firstLook) : 'settled'
        // `check` scheduled the next attempt of a failed post or read itself.
        if (look !== 'failed' && look !== 'unreadable') this.unposted.delete(r.sessionId)
      }
      for (const [notificationId, r] of unfinished) {
        if (this.unfinished.get(notificationId) === r) await this.finish(notificationId, r)
      }
    })
  }

  private enqueue(run: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(run, run)
    return this.queue
  }

  /** The next attempt of a failed post, or null (logged) when there will be none. */
  private nextAttempt(previous: Retry | undefined, sessionId: string, err: unknown): Retry | null {
    const attempts = (previous?.attempts ?? 0) + 1
    if (permanent(err) || attempts >= RETRY_ATTEMPTS) {
      this.deps.logger.warn('giving up posting the agent answer', { sessionId, attempts, err })
      return null
    }
    const nextAt = this.deps.clock.now() + RETRY_BASE_MS * 2 ** (attempts - 1)
    this.deps.logger.warn('could not post the agent answer; trying again later', { sessionId, attempts, err })
    return { sessionId, attempts, nextAt }
  }

  private async check(session: StoredSession, firstLook: boolean): Promise<Look> {
    const { host, store, logger } = this.deps
    if (!host.capabilities().readTranscript) return 'settled'
    let entries: TranscriptEntry[]
    try {
      const transcript = await host.readTranscript(session.sessionId, READ_LIMIT)
      // The transcript's own state wins; when it cannot tell, Orca's state (done) stands.
      if (transcript.state === 'working') return 'working'
      entries = transcript.entries
    } catch (err) {
      // A failed read is an attempt too, whoever looked: looked at again later, backing off and
      // stopping like a failed post. The turn behind it, if one failed before, stays the same.
      logger.debug('transcript read failed', { sessionId: session.sessionId, err: errorMessage(err) })
      const previous = this.unposted.get(session.sessionId)
      const next = this.nextAttempt(previous, session.sessionId, err)
      if (next)
        this.unposted.set(session.sessionId, {
          ...next,
          firstLook: previous?.firstLook ?? firstLook,
          turnId: previous?.turnId ?? null,
        })
      else this.unposted.delete(session.sessionId)
      return 'unreadable'
    }
    const turn = finishedTurn(entries)
    if (!turn) return 'settled'
    const key = `relay:last:${session.sessionId}`
    const id = sha256(
      `${turn.prompts.join('\n\u0000')}\n\u0001${turn.answer.trim().slice(0, ANSWER_ID_CHARS)}`,
    )
    if (store.getState<string>(key) === id) return 'settled'
    let posted: Posted | null
    try {
      posted = await this.relay(session, turn, entries, firstLook)
    } catch (err) {
      // Nothing is marked: the turn is looked at again later, or given up on (and marked seen).
      // Attempts count per turn: a newer turn starts afresh.
      const previous = this.unposted.get(session.sessionId)
      const next = this.nextAttempt(previous?.turnId === id ? previous : undefined, session.sessionId, err)
      if (next) this.unposted.set(session.sessionId, { ...next, firstLook, turnId: id })
      else {
        this.unposted.delete(session.sessionId)
        store.setState(key, id)
      }
      return 'failed'
    }
    this.unposted.delete(session.sessionId)
    store.setState(key, id)
    if (posted?.unfinished) {
      const next = this.nextAttempt(undefined, session.sessionId, null)
      if (next) this.unfinished.set(posted.notification.id, { ...next, markdown: posted.unfinished })
    }
    return 'settled'
  }

  /** Posts the rest of an answer cut short (see `Notifier.finishCard`). */
  private async finish(notificationId: string, r: Unfinished): Promise<void> {
    try {
      await this.deps.notifier.finishCard(notificationId, r.markdown)
      this.unfinished.delete(notificationId)
    } catch (err) {
      const next = this.nextAttempt(r, r.sessionId, err)
      if (next) this.unfinished.set(notificationId, { ...next, markdown: r.markdown })
      else this.unfinished.delete(notificationId)
    }
  }

  private async relay(
    session: StoredSession,
    turn: FinishedTurn,
    entries: readonly TranscriptEntry[],
    firstLook: boolean,
  ): Promise<Posted | null> {
    const { notifier, config, clock, store } = this.deps
    const cut = turn.clipped ? `\n\n${this.deps.strings().answerClipped}` : ''
    const answer = `${redactSecrets(turn.answer.trim())}${cut}`
    const { answered, settled } = this.sortPending(session, entries, turn, firstLook)
    // Marked once the turn is dealt with: when its post fails, the messages still wait for it.
    const settle = () => {
      const now = clock.now()
      for (const d of settled) store.saveDelivery({ ...d, answeredAt: now })
      for (const d of answered) store.saveDelivery({ ...d, sessionId: session.sessionId, answeredAt: now })
    }
    if (answered.length > 0 && config.relay.replies) {
      // The newest message from Telegram the turn took gets the answer as its reply.
      const replyTo = answered.at(-1)!.sourceMessageId
      const posted = await notifier.relay({ session, body: answer, replyTo, silent: false })
      settle()
      return posted
    }
    // A turn that ended before Orcagram was watching is not news.
    // Mirrored turns go to the project's own topic only (General stays for service messages).
    const project = session.projectId ? store.getProject(session.projectId) : null
    if (firstLook || project?.mode !== 'topic' || !this.mirrorOn(project.id)) {
      settle()
      return null
    }
    const fromTelegram = this.fromTelegram(session).map((d) => d.text)
    const quoted = turn.prompts
      .filter((p) => !fromTelegram.some((typed) => typedIn([p], typed)))
      .map((p) => `> 🖥 ${mdEscape(truncate(readable(redactSecrets(p)), PROMPT_QUOTE))}`)
    const body = quoted.length ? `${quoted.join('\n>\n')}\n\n${answer}` : answer
    const posted = await notifier.relay({ session, body, replyTo: null, silent: true })
    settle()
    return posted
  }

  /** Messages from Telegram typed into this session in the last hours. */
  private fromTelegram(session: StoredSession): StoredDelivery[] {
    const since = this.deps.clock.now() - PENDING_MS
    return this.deps.store.listDeliveries({ status: ['delivered'], since }).filter(
      (d) =>
        d.sessionId === session.sessionId ||
        // A message that started a new agent was typed before Orca gave the session an id.
        (d.sessionId === null && d.terminalHandle !== null && d.terminalHandle === session.terminalHandle),
    )
  }

  /**
   * What the turn that just ended means for each message from Telegram still waiting on this
   * session:
   * - among the turn's prompts: the turn answered it;
   * - earlier in the transcript: an earlier turn answered it, before Orcagram was watching;
   * - nowhere in the transcript window, with the turn begun before the window (start unknown): the turn took it
   *   there (Claude and Codex take what is typed during a turn into that turn, and a long turn
   *   pushes its first prompt out of Orca's window);
   * - nowhere, with the whole turn in view: the turn did not take it. It is still in the agent's
   *   input queue and waits for its turn, unless Orcagram is looking at the session for the first
   *   time: then an earlier, unseen turn answered it.
   */
  private sortPending(
    session: StoredSession,
    entries: readonly TranscriptEntry[],
    turn: FinishedTurn,
    firstLook: boolean,
  ): { answered: StoredDelivery[]; settled: StoredDelivery[] } {
    const earlier = entries
      .slice(0, turn.start ?? 0)
      .filter((e) => e.role === 'user')
      .map((e) => e.text)
    const answered: StoredDelivery[] = []
    const settled: StoredDelivery[] = []
    // Deliveries stored before `answeredAt` existed lack it: they are waiting too.
    for (const d of this.fromTelegram(session).filter((x) => (x.answeredAt ?? null) === null)) {
      if (typedIn(turn.prompts, d.text)) answered.push(d)
      else if (typedIn(earlier, d.text)) settled.push(d)
      else if (turn.start === null) answered.push(d)
      else if (firstLook) settled.push(d)
    }
    return { answered, settled }
  }
}
