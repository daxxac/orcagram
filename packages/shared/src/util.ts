import { createHash, randomBytes, randomUUID } from 'node:crypto'

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })

/**
 * A signal that aborts after `ms`, or earlier when `signal` (if given) aborts. A timeout aborts
 * with a DOMException named `TimeoutError`; the caller's abort keeps its own reason.
 */
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

export function newId(): string {
  return randomUUID()
}

/** URL-safe random token; `bytes` of entropy. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

/** Short random id for Telegram callback data (≤ 64 bytes per button). */
export function shortId(length = 12): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) out += alphabet[bytes[i]! % alphabet.length]
  return out
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Serializes async work per key: tasks with the same key run one after another. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>()

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    const tail = next.catch(() => undefined)
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return next
  }
}

/** Truncates to `max` UTF-16 units on a code point boundary, adding an ellipsis. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = Math.max(0, max - 1)
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1
  return `${text.slice(0, cut).trimEnd()}…`
}

export function stripRefsHeads(branch: string | null | undefined): string | null {
  if (!branch) return null
  return branch.replace(/^refs\/heads\//, '')
}

/** Removes C0/C1 control characters except tab and newline (user text bound for a terminal). */
export function stripControlChars(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  const rest = m % 60
  return rest ? `${h}h ${rest}m` : `${h}h`
}

/** Parses durations like `30m`, `2h`, `1d`, `90s`; bare numbers are minutes. */
export function parseDuration(input: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d)?\s*$/i.exec(input)
  if (!m) return null
  const value = Number(m[1])
  const unit = (m[2] ?? 'm').toLowerCase()
  const factor = unit.startsWith('s')
    ? 1000
    : unit.startsWith('h')
      ? 3_600_000
      : unit === 'd'
        ? 86_400_000
        : 60_000
  return Math.round(value * factor)
}
