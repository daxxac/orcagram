import type { Logger } from '@orcagram/shared'
import { errorMessage, isOrcagramError, redactSecrets, sha256, truncate } from '@orcagram/shared'
import type { OrcagramConfig } from './config.js'
import { mdEscape } from './format/markdown.js'
import type { Strings } from './i18n.js'
import type { Notifier } from './notifier.js'
import type { AgentHost, Transcript, TranscriptEntry } from './ports/agent-host.js'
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
/** From this length on, a typed message is told by its words wherever they are in a prompt. */
const MATCH_ANYWHERE = 24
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
/** Looks at a transcript that does not show the end of a turn yet, with the same pauses between. */
const BEHIND_LOOKS = 4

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

/** What a look at a session was about: kept when it is looked at again. */
interface Moment {
  /** The turn is not news: only a message from Telegram makes it one. */
  firstLook: boolean
  /** When the registry saw the turn's end: what was typed later is for another turn. */
  seenAt: number
}

/** A finished turn that could not be posted: its session is looked at again. */
interface Unposted extends Retry, Moment {
  /** The turn that failed (null: its transcript could not be read); its attempts count only for it. */
  turnId: string | null
}

/**
 * How a look at a session went: `settled` — nothing (more) to post; `running` — the transcript does
 * not show the latest turn ended (yet); `unreadable` — the transcript could not be read; `failed` —
 * a post failed. The last two scheduled the next attempt, or gave up.
 */
type Look = 'settled' | 'running' | 'unreadable' | 'failed'

/**
 * A session whose turn has ended by the host's account and not by its transcript's: the transcript
 * may be a moment behind. It is looked at again while the session stays as it was.
 */
interface Behind extends Retry, Moment {
  state: StoredSession['state']
  words: string | null
}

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

/** A turn of a transcript that ended on the agent's words. */
export interface FinishedTurn {
  /**
   * Index of the turn's first entry; null when the turn may have begun before the transcript
   * window (the window opens inside it, not on a prompt or right after the previous turn's words).
   */
  start: number | null
  /** Index of the words it ended on. */
  end: number
  /** What the user said during the turn, oldest first. */
  prompts: string[]
  answer: string
  /** The host gave only the start of the answer. */
  clipped: boolean
}

/**
 * Reads the finished turns off a transcript, oldest first. A turn ends on words with a user message
 * right after them; words that end the transcript end a turn only if the host says so (`atRest`).
 */
export function finishedTurns(entries: readonly TranscriptEntry[], atRest: boolean): FinishedTurn[] {
  const turns: FinishedTurn[] = []
  // Only a prompt at the start of the window shows that a turn began there; other entries belong
  // to a turn begun before it.
  let start: number | null = entries[0]?.role === 'user' ? 0 : null
  let prompts: string[] = []
  entries.forEach((e, i) => {
    if (e.role === 'user') prompts.push(e.text)
    if (e.role !== 'assistant' || !e.text.trim()) return
    const next = entries[i + 1]
    if (next ? next.role !== 'user' : !atRest) return
    turns.push({ start, end: i, prompts, answer: e.text, clipped: e.clipped })
    start = i + 1
    prompts = []
  })
  return turns
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** A prompt as the user wrote it, for quoting: pasted text without its wrapper. */
function readable(prompt: string): string {
  return normalize(prompt.replace(PASTE_TAG, ' '))
}

/** Whether a prompt of a transcript holds the typed message, alone or with others around it. */
function holds(prompt: string, typed: string): boolean {
  const wanted = normalize(typed)
  if (!wanted) return false
  if (wanted.length >= MATCH_ANYWHERE) return normalize(prompt).includes(wanted.slice(0, MATCH_PREFIX))
  // A short message ("yes") can be part of any prompt: it has to be whole lines of this one.
  const lines = prompt.replace(PASTE_TAG, '\n').split('\n').map(normalize).filter(Boolean)
  return lines.some((_, i) => {
    let said = ''
    for (let j = i; j < lines.length && said.length < wanted.length; j++)
      said = normalize(`${said} ${lines[j]}`)
    return said === wanted
  })
}

/** Whether the typed message is among `texts` (the user's messages of a transcript). */
function typedIn(texts: readonly string[], typed: string): boolean {
  return texts.some((t) => holds(t, typed))
}

/** Identifies a turn: a host may give it again, with its long answer whole or cut. */
function turnId(turn: FinishedTurn): string {
  return sha256(`${turn.prompts.join('\n\u0000')}\n\u0001${turn.answer.trim().slice(0, ANSWER_ID_CHARS)}`)
}

/**
 * Brings agents' answers back to Telegram, read from the agent's own transcript when its turn ends
 * (never from the terminal screen):
 *
 * - a message the user sent from Telegram is answered there: the agent's final words of the turn
 *   that took the message are posted as a reply to it. An agent that ended the turn with work left
 *   in the background goes on with it later: what it says then is a reply to that message too;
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
  /** By session: the transcript does not show the end of the latest turn yet. */
  private readonly behind = new Map<string, Behind>()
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

  /** A project's own `/mirror` setting goes on under its new id. */
  changeProjectId(from: string, to: string): void {
    const { store } = this.deps
    const own = store.getState<boolean>(`mirror:${from}`)
    if (own === null) return
    store.setState(`mirror:${to}`, own)
    store.setState(`mirror:${from}`, null)
  }

  /**
   * Looks at sessions the registry saw finish a turn (`ended`: at rest, or with new last words) and
   * at those whose last turn is not news (`baseline`), though it may still answer a message from
   * Telegram. Runs one batch at a time.
   */
  observe(batch: {
    ended: StoredSession[]
    baseline: StoredSession[]
    gone: StoredSession[]
  }): Promise<void> {
    const run = async () => {
      for (const s of batch.gone) {
        this.deps.store.setState(`relay:last:${s.sessionId}`, null)
        this.deps.store.setState(`relay:open:${s.sessionId}`, null)
        this.unposted.delete(s.sessionId)
        this.behind.delete(s.sessionId)
      }
      for (const s of batch.baseline) await this.look(s, { firstLook: true, seenAt: s.lastSeenAt })
      for (const s of batch.ended) await this.look(s, { firstLook: false, seenAt: s.lastSeenAt })
    }
    return this.enqueue(run)
  }

  /**
   * Tries again, when their time has come, posts that failed (a turn not posted at all, or the rest
   * of an answer cut short) and transcripts that were behind. Called on every poll; each is tried a
   * limited number of times, with growing pauses, and not again after a failure retrying cannot fix.
   */
  retry(): Promise<void> {
    const { store, clock } = this.deps
    const now = clock.now()
    const unposted = [...this.unposted.values()].filter((r) => r.nextAt <= now)
    const behind = [...this.behind.values()].filter((r) => r.nextAt <= now)
    const unfinished = [...this.unfinished].filter(([, r]) => r.nextAt <= now)
    if (unposted.length === 0 && behind.length === 0 && unfinished.length === 0) return Promise.resolve()
    return this.enqueue(async () => {
      for (const r of unposted) {
        if (this.unposted.get(r.sessionId) !== r) continue // settled meanwhile
        const session = store.getSession(r.sessionId)
        const look = session?.live ? await this.check(session, r) : 'settled'
        // `check` scheduled the next attempt of a failed post or read itself.
        if (look !== 'failed' && look !== 'unreadable') this.unposted.delete(r.sessionId)
      }
      for (const r of behind) {
        if (this.behind.get(r.sessionId) !== r) continue
        this.behind.delete(r.sessionId)
        const session = store.getSession(r.sessionId)
        // One that moved on is heard about again when that turn ends.
        if (session?.live && session.state === r.state && session.lastAssistantMessage === r.words)
          await this.look(session, r, r.attempts + 1)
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
    this.deps.logger.warn('could not post the agent answer; trying again later', { sessionId, attempts, err })
    return { sessionId, attempts, nextAt: this.pauseAfter(attempts) }
  }

  private pauseAfter(attempts: number): number {
    return this.deps.clock.now() + RETRY_BASE_MS * 2 ** (attempts - 1)
  }

  /** Checks a session whose turn has ended by the host's account; `looks` counts this look. */
  private async look(session: StoredSession, moment: Moment, looks = 1): Promise<void> {
    this.behind.delete(session.sessionId)
    const look = await this.check(session, moment)
    if (look !== 'running' || looks >= BEHIND_LOOKS) return
    // On a first look nobody said that a turn has just ended; only a waiting message is worth more.
    if (moment.firstLook && this.waiting(session).length === 0) return
    this.behind.set(session.sessionId, {
      sessionId: session.sessionId,
      attempts: looks,
      nextAt: this.pauseAfter(looks),
      firstLook: moment.firstLook,
      seenAt: moment.seenAt,
      state: session.state,
      words: session.lastAssistantMessage,
    })
  }

  private async check(session: StoredSession, { firstLook, seenAt }: Moment): Promise<Look> {
    const { host, store, logger } = this.deps
    const { sessionId } = session
    if (!host.capabilities().readTranscript) return 'settled'
    let transcript: Transcript
    try {
      transcript = await host.readTranscript(sessionId, READ_LIMIT)
    } catch (err) {
      // A failed read is an attempt too, whoever looked: looked at again later, backing off and
      // stopping like a failed post. The turn behind it, if one failed before, stays the same.
      logger.debug('transcript read failed', { sessionId, err: errorMessage(err) })
      const previous = this.unposted.get(sessionId)
      const next = this.nextAttempt(previous, sessionId, err)
      if (next)
        this.unposted.set(sessionId, {
          ...next,
          firstLook: previous?.firstLook ?? firstLook,
          seenAt,
          turnId: previous?.turnId ?? null,
        })
      else this.unposted.delete(sessionId)
      return 'unreadable'
    }
    const { entries } = transcript
    // The transcript's own state wins; when it cannot tell, the host's state of the session stands.
    const atRest = transcript.state === 'done' || (transcript.state === 'unknown' && session.state === 'done')
    const turns = finishedTurns(entries, atRest)
    const last = turns.at(-1)
    if (!last) return 'running'
    const latest = last.end === entries.length - 1 ? last : null
    const key = `relay:last:${sessionId}`
    const id = turnId(last)
    if (latest && store.getState<string>(key) === id && !this.saidAgain(session, latest, seenAt)) {
      // Nothing is left running in the background: there is no more to come on the last message.
      if (session.state === 'done') store.setState(`relay:open:${sessionId}`, null)
      return 'settled'
    }
    try {
      await this.relay(session, turns, latest, { firstLook, seenAt })
    } catch (err) {
      // Nothing is marked: the turn is looked at again later, or given up on (and marked seen).
      // Attempts count per turn: a newer turn starts afresh.
      const previous = this.unposted.get(sessionId)
      const next = this.nextAttempt(previous?.turnId === id ? previous : undefined, sessionId, err)
      if (next) this.unposted.set(sessionId, { ...next, firstLook, seenAt, turnId: id })
      else {
        this.unposted.delete(sessionId)
        if (latest) store.setState(key, id)
      }
      return 'failed'
    }
    this.unposted.delete(sessionId)
    if (!latest) return 'running'
    store.setState(key, id)
    return 'settled'
  }

  /**
   * Whether a turn known by its words alone (the host has no transcript of the agent) is a new one
   * that ended on the same words as the last: the agent came to rest again after taking a message.
   */
  private saidAgain(session: StoredSession, turn: FinishedTurn, seenAt: number): boolean {
    if (turn.start !== null || turn.prompts.length > 0) return false
    return this.waiting(session).some((d) => d.updatedAt < session.stateChangedAt && d.updatedAt <= seenAt)
  }

  /** Posts an answer; the rest of one whose text was cut short is posted later. */
  private async post(input: Parameters<Notifier['relay']>[0]): Promise<void> {
    const posted = await this.deps.notifier.relay(input)
    if (!posted.unfinished) return
    const next = this.nextAttempt(undefined, input.session.sessionId, null)
    if (next) this.unfinished.set(posted.notification.id, { ...next, markdown: posted.unfinished })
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

  /**
   * Posts what the finished turns in view have to say, oldest first. Of the turns before the latest
   * one only answers to messages still waiting are news: the agent took up its next turn before
   * Orcagram looked. Without a `latest` turn the agent is in the middle of one.
   */
  private async relay(
    session: StoredSession,
    turns: readonly FinishedTurn[],
    latest: FinishedTurn | null,
    moment: Moment,
  ): Promise<void> {
    const { config, store } = this.deps
    const { answered, settled } = this.sortWaiting(session, turns, latest, moment)
    this.settle(session, settled)
    for (const [turn, messages] of answered) {
      if (turn === latest) continue
      // The newest message from Telegram the turn took gets the answer as its reply.
      const replyTo = messages.at(-1)!.sourceMessageId
      if (config.relay.replies)
        await this.post({ session, body: this.answerOf(turn), replyTo, silent: false })
      this.settle(session, messages)
    }
    if (!latest) return
    const messages = answered.get(latest) ?? []
    // Settled once the turn is dealt with: when its post fails, the messages still wait for it.
    if (await this.reply(session, latest, messages)) {
      this.settle(session, messages)
      return
    }
    this.settle(session, messages)
    // A turn that ended before Orcagram was watching is not news.
    // Mirrored turns go to the project's own topic only (General stays for service messages).
    const project = session.projectId ? store.getProject(session.projectId) : null
    if (moment.firstLook || project?.mode !== 'topic' || !this.mirrorOn(project.id)) return
    const quoted = latest.prompts
      .filter((p) => !this.isFromTelegram(session, p))
      .map((p) => `> 🖥 ${mdEscape(truncate(readable(redactSecrets(p)), PROMPT_QUOTE))}`)
    const answer = this.answerOf(latest)
    const body = quoted.length ? `${quoted.join('\n>\n')}\n\n${answer}` : answer
    await this.post({ session, body, replyTo: null, silent: true })
  }

  private answerOf(turn: FinishedTurn): string {
    const cut = turn.clipped ? `\n\n${this.deps.strings().answerClipped}` : ''
    return `${redactSecrets(turn.answer.trim())}${cut}`
  }

  /**
   * Posts the latest turn as a reply to a message from Telegram, if it is one: to the newest of the
   * `messages` it took or, when the agent only went on with what it had left in the background, to
   * the message it answered before (`relay:open:<session>`). False when it is neither.
   */
  private async reply(
    session: StoredSession,
    turn: FinishedTurn,
    messages: readonly StoredDelivery[],
  ): Promise<boolean> {
    const { config, store } = this.deps
    if (!config.relay.replies) return false
    const key = `relay:open:${session.sessionId}`
    const working = session.state === 'working'
    let replyTo: number | null
    let silent = false
    if (messages.length > 0) replyTo = messages.at(-1)!.sourceMessageId
    else {
      replyTo = store.getState<number>(key)
      // A prompt typed in the terminal since then opened a conversation of its own.
      if (replyTo === null || !turn.prompts.every((p) => this.isFromTelegram(session, p))) {
        store.setState(key, null)
        return false
      }
      // Steps on the way make no sound; what the agent says when all is done does.
      silent = working
    }
    await this.post({ session, body: this.answerOf(turn), replyTo, silent })
    store.setState(key, working ? replyTo : null)
    return true
  }

  private settle(session: StoredSession, messages: readonly StoredDelivery[]): void {
    const { store, clock } = this.deps
    for (const d of messages)
      store.saveDelivery({ ...d, sessionId: session.sessionId, answeredAt: clock.now() })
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

  private isFromTelegram(session: StoredSession, prompt: string): boolean {
    return this.fromTelegram(session).some((d) => holds(prompt, d.text))
  }

  /** Messages from Telegram the session has not answered yet. */
  private waiting(session: StoredSession): StoredDelivery[] {
    // Deliveries stored before `answeredAt` existed lack it: they are waiting too.
    return this.fromTelegram(session).filter((d) => (d.answeredAt ?? null) === null)
  }

  /**
   * What the finished turns mean for each message from Telegram still waiting on this session:
   * - among the latest turn's prompts: that turn answered it;
   * - among an earlier turn's: that one did, and the agent took up the next before Orcagram looked
   *   (`settled` when Orcagram is only now starting to watch: the answer is old). A text sent more
   *   than once does not tell which of them the turn took, so it waits for a turn that does;
   * - nowhere, with the latest turn begun before the window: that turn took it there (Claude and
   *   Codex take what is typed during a turn into that turn, and a long turn pushes its first
   *   prompt out of Orca's window), unless it was typed after the turn had ended;
   * - nowhere, with the whole turn in view: the turn did not take it. It is still in the agent's
   *   input queue and waits for its turn, unless Orcagram is looking at the session for the first
   *   time: then an earlier, unseen turn answered it.
   */
  private sortWaiting(
    session: StoredSession,
    turns: readonly FinishedTurn[],
    latest: FinishedTurn | null,
    { firstLook, seenAt }: Moment,
  ): { answered: Map<FinishedTurn, StoredDelivery[]>; settled: StoredDelivery[] } {
    const byTurn = new Map<FinishedTurn, StoredDelivery[]>(turns.map((t) => [t, []]))
    const settled: StoredDelivery[] = []
    // In the middle of a turn a first look tells nothing yet: that turn's end will.
    const waiting = firstLook && !latest ? [] : this.waiting(session)
    const sent = this.fromTelegram(session).map((d) => normalize(d.text))
    for (const d of waiting) {
      if (latest && typedIn(latest.prompts, d.text)) {
        byTurn.get(latest)!.push(d)
        continue
      }
      const earlier = turns.findLast((t) => t !== latest && typedIn(t.prompts, d.text))
      if (earlier) {
        if (firstLook) settled.push(d)
        else if (sent.filter((text) => text === normalize(d.text)).length === 1) byTurn.get(earlier)!.push(d)
      } else if (latest && latest.start === null) {
        if (d.updatedAt <= seenAt) byTurn.get(latest)!.push(d)
      } else if (firstLook) settled.push(d)
    }
    return { answered: new Map([...byTurn].filter(([, messages]) => messages.length > 0)), settled }
  }
}
