import fs from 'node:fs'
import { formatDuration, type ProjectMode, ProjectModeSchema } from '@orcagram/shared'
import type { Context } from '../context.js'
import { installedRuntimeVersion } from '../runtime.js'
import { serviceState } from '../service.js'
import { c, mark, out, printJson, table } from '../ui.js'

const STATE = { working: '🟢', waiting: '🟡', blocked: '🟠', done: '⚪' } as const

export async function runStatus(ctx: Context): Promise<void> {
  const status = await ctx.client.status()
  const service = serviceState()
  if (ctx.json) return printJson({ ...status, service, runtime: installedRuntimeVersion(ctx.paths) })
  const t = status.telegram
  const h = status.host
  const n = status.counts
  out(
    `${c.bold('Orcagram')} ${status.health.version} ${c.dim(`pid ${status.health.pid}, up ${formatDuration(Date.now() - Date.parse(status.health.startedAt))}`)}`,
  )
  out(
    `${!t.connected ? mark.fail : t.polling === 'running' ? mark.ok : t.polling === 'starting' ? mark.warn : mark.fail} Telegram  ${t.botUsername ? `@${t.botUsername}` : '—'} in ${t.chatTitle ?? '—'} ${c.dim(`(polling ${t.polling})`)}${t.lastError ? `\n    ${c.red(t.lastError)}` : ''}`,
  )
  out(
    `${h.reachable ? mark.ok : mark.fail} Orca      ${h.reachable ? h.version : (h.lastError ?? 'unreachable')}${h.bridge ? c.dim(' + plugin') : ''}`,
  )
  if (service.supported)
    out(
      `${service.running ? mark.ok : mark.warn} Service   ${service.running ? `launchd, pid ${service.pid}` : service.loaded ? 'loaded, not running' : 'not installed (running in the foreground?)'}`,
    )
  out(
    `  ${n.projects} projects, ${n.topics} topics · ${n.liveSessions} agents: ${STATE.working} ${n.working} working, ${STATE.waiting} ${n.waiting} waiting, ${STATE.done} ${n.idle} idle`,
  )
  if (n.pendingQuestions || n.queuedMessages)
    out(`  ${n.pendingQuestions} open questions, ${n.queuedMessages} queued messages`)
  if (status.mutedUntil) out(`  ${c.yellow('muted')} until ${new Date(status.mutedUntil).toLocaleString()}`)
}

export async function runSessions(ctx: Context, all: boolean): Promise<void> {
  const { sessions } = await ctx.client.sessions()
  const list = all ? sessions : sessions.filter((s) => s.live)
  if (ctx.json) return printJson(list)
  if (list.length === 0) return out('No live agents.')
  table([
    [c.dim('state'), c.dim('agent'), c.dim('project'), c.dim('title'), c.dim('session')],
    ...list.map((s) => [
      `${STATE[s.state]} ${s.state}`,
      s.agentLabel,
      s.projectName ?? '—',
      (s.title ?? '').slice(0, 40),
      c.dim(s.sessionId.slice(0, 8)),
    ]),
  ])
}

export async function runProjects(ctx: Context): Promise<void> {
  const { projects } = await ctx.client.projects()
  if (ctx.json) return printJson(projects)
  table([
    [c.dim('mode'), c.dim('project'), c.dim('topic'), c.dim('agents'), c.dim('id')],
    ...projects
      .filter((p) => !p.removed)
      .map((p) => [p.mode, p.name, p.topicTitle ?? '—', String(p.liveSessions), c.dim(p.id)]),
  ])
}

export interface ProjectSetOptions {
  mode?: string
  emoji?: string
  topicTitle?: string
  threadId?: string
}

export async function runProjectSet(ctx: Context, ref: string, opts: ProjectSetOptions): Promise<void> {
  const { projects } = await ctx.client.projects()
  const matches = projects.filter((p) => p.id === ref || p.name.toLowerCase() === ref.toLowerCase())
  if (matches.length === 0) throw new Error(`No project "${ref}" (see orcagram projects)`)
  if (matches.length > 1)
    throw new Error(`"${ref}" names several projects; use the id: ${matches.map((p) => p.id).join(', ')}`)
  const mode = opts.mode === undefined ? undefined : (ProjectModeSchema.parse(opts.mode) as ProjectMode)
  const updated = await ctx.client.updateProject(matches[0]!.id, {
    mode,
    emoji: opts.emoji === undefined ? undefined : opts.emoji === 'auto' ? null : opts.emoji,
    topicTitle: opts.topicTitle,
    threadId: opts.threadId === undefined ? undefined : Number(opts.threadId),
  })
  if (ctx.json) return printJson(updated)
  out(`${updated.name}: ${updated.mode}${updated.topicTitle ? `, topic "${updated.topicTitle}"` : ''}`)
}

/** "Who is waiting for me?" in the terminal. */
export async function runWaiting(ctx: Context): Promise<void> {
  const { items } = await ctx.client.waiting()
  if (ctx.json) return printJson(items)
  if (items.length === 0) return out('Nobody is waiting for you. ✨')
  for (const item of items) {
    const icon =
      item.kind === 'approval'
        ? '🔐'
        : item.kind === 'question'
          ? '❓'
          : item.kind === 'agent_blocked'
            ? '🟠'
            : '🟡'
    out(
      `${icon} ${c.bold(item.projectName ?? 'General')} · ${item.agentLabel}${item.branch ? c.dim(` (${item.branch})`) : ''}`,
    )
    out(`   ${item.summary}`)
    if (item.link) out(`   ${c.cyan(item.link)}`)
  }
}

export async function runSync(ctx: Context): Promise<void> {
  const r = await ctx.client.sync()
  if (ctx.json) return printJson(r)
  out(`${r.projectsSeen} projects`)
  if (r.topicsCreated.length) out(`${mark.ok} created: ${r.topicsCreated.join(', ')}`)
  if (r.topicsRenamed.length) out(`${mark.ok} renamed: ${r.topicsRenamed.join(', ')}`)
  if (r.projectsRemoved.length)
    out(`${mark.skip} removed from Orca (topics kept): ${r.projectsRemoved.join(', ')}`)
  for (const s of r.skipped) out(`${mark.skip} ${s.project}: ${s.reason}`)
  for (const e of r.errors) out(`${mark.fail} ${e.project}: ${e.error}`)
}

export async function runLogs(ctx: Context, lines: number, follow: boolean): Promise<void> {
  const file = ctx.paths.logFile
  if (!fs.existsSync(file)) throw new Error(`No log yet at ${file}`)
  let offset = fs.statSync(file).size
  process.stdout.write(lastLines(file, offset, lines))
  if (!follow) return
  // Follow appended lines; a rotated (shorter) log is read again from its start.
  await new Promise<void>((resolve) => {
    const read = () => {
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0
      if (size < offset) offset = 0
      if (size === offset) return
      const fd = fs.openSync(file, 'r')
      try {
        const buf = Buffer.alloc(size - offset)
        fs.readSync(fd, buf, 0, buf.length, offset)
        process.stdout.write(buf)
        offset = size
      } finally {
        fs.closeSync(fd)
      }
    }
    fs.watchFile(file, { interval: 500 }, read)
    process.once('SIGINT', () => {
      fs.unwatchFile(file, read)
      resolve()
    })
  })
}

/** The last `count` lines of the first `size` bytes of `file`, read backwards in chunks. */
export function lastLines(file: string, size: number, count: number): string {
  if (count === 0 || size === 0) return ''
  const fd = fs.openSync(file, 'r')
  try {
    const chunks: Buffer[] = []
    let newlines = 0
    let start = size
    // count + 1 newlines are enough: the last line usually ends with one.
    while (start > 0 && newlines <= count) {
      const from = Math.max(0, start - 64 * 1024)
      const buf = Buffer.alloc(start - from)
      fs.readSync(fd, buf, 0, buf.length, from)
      chunks.unshift(buf)
      for (const byte of buf) if (byte === 0x0a) newlines++
      start = from
    }
    // Decode once: a multi-byte character may straddle two chunks.
    const text = Buffer.concat(chunks).toString('utf8')
    const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n')
    return `${lines.slice(-count).join('\n')}\n`
  } finally {
    fs.closeSync(fd)
  }
}
