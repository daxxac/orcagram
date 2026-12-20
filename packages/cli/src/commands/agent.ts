import path from 'node:path'
import {
  type Action,
  type AskResult,
  collectCallerContext,
  type FileRef,
  NOTIFICATION_TYPES,
  type NotificationType,
  type Priority,
} from '@orcagram/shared'
import type { Context } from '../context.js'
import { out, printJson, readStdin } from '../ui.js'

export interface NotifyOptions {
  words: string[]
  type?: string
  title?: string
  files: string[]
  priority?: string
  silent?: boolean
  loud?: boolean
  project?: string
  session?: string
  dedupeKey?: string
}

function oneOf<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  what: string,
): T | undefined {
  if (value === undefined) return undefined
  if ((allowed as readonly string[]).includes(value)) return value as T
  throw new Error(`Unknown ${what} "${value}" (use ${allowed.join(', ')})`)
}

async function messageFrom(words: string[]): Promise<string> {
  if (words.length === 1 && words[0] === '-') return readStdin()
  if (words.length > 0) return words.join(' ')
  if (!process.stdin.isTTY) return readStdin()
  return ''
}

/** `orcagram notify`: the message an agent sends when something worth a phone buzz happens. */
export async function runNotify(ctx: Context, opts: NotifyOptions): Promise<void> {
  const message = await messageFrom(opts.words)
  const files: FileRef[] = opts.files.map((f) => ({ path: path.resolve(f), kind: 'auto' }))
  const result = await ctx.client.notify({
    message,
    type: oneOf<NotificationType>(opts.type, NOTIFICATION_TYPES, 'type'),
    title: opts.title,
    files: files.length ? files : undefined,
    priority: oneOf<Priority>(opts.priority, ['low', 'normal', 'high'], 'priority'),
    silent: opts.silent ? true : opts.loud ? false : undefined,
    project: opts.project,
    sessionId: opts.session,
    dedupeKey: opts.dedupeKey,
    caller: collectCallerContext(),
  })
  if (ctx.json) return printJson(result)
  if (result.deduplicated) return out('Skipped: the same notification was sent a moment ago.')
  const where = result.project ? result.project.name : 'General'
  out(`Sent to ${where}${result.link ? `: ${result.link}` : ''}`)
  for (const w of result.warnings) out(`warning: ${w}`)
}

export interface AskOptions {
  words: string[]
  options: string[]
  title?: string
  wait: number
  approval?: boolean
}

/** `label` or `label=value` → a button. */
export function parseOption(spec: string): Action {
  const eq = spec.indexOf('=')
  const label = (eq >= 0 ? spec.slice(0, eq) : spec).trim()
  const value = (eq >= 0 ? spec.slice(eq + 1) : spec).trim()
  if (!label || !value) throw new Error(`Invalid --option "${spec}" (use "Label" or "Label=value")`)
  return { label, value }
}

/** Runs `fn` with a signal that Ctrl-C aborts: the daemon then keeps the answer for the terminal. */
async function abortOnInterrupt<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController()
  const onInterrupt = () => abort.abort()
  process.once('SIGINT', onInterrupt)
  try {
    return await fn(abort.signal)
  } finally {
    process.off('SIGINT', onInterrupt)
  }
}

/** Exit codes: 0 answered, 2 still pending, 3 expired or cancelled. */
function finish(ctx: Context, r: AskResult): void {
  if (ctx.json) printJson(r)
  else if (r.status === 'answered') out(r.answer?.text ?? '')
  else if (r.status === 'pending') out(`pending ${r.questionId}`)
  else out(r.status)
  process.exitCode = r.status === 'answered' ? 0 : r.status === 'pending' ? 2 : 3
}

export async function runAsk(ctx: Context, opts: AskOptions): Promise<void> {
  const question = await messageFrom(opts.words)
  const request = {
    question,
    title: opts.title,
    type: opts.approval ? ('approval' as const) : ('question' as const),
    options: opts.options.length ? opts.options.map(parseOption) : undefined,
    waitSec: opts.wait,
    caller: collectCallerContext(),
  }
  finish(ctx, await abortOnInterrupt((signal) => ctx.client.ask(request, signal)))
}

export async function runReply(ctx: Context, questionId: string, wait: number): Promise<void> {
  finish(ctx, await abortOnInterrupt((signal) => ctx.client.getReply(questionId, wait, signal)))
}
