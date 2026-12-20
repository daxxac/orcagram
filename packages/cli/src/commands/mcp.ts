import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { runStdioServer } from '@orcagram/mcp-server'
import { CALLER_ENV_KEYS, LocalApiClient, type OrcagramPaths, resolvePaths, which } from '@orcagram/shared'
import {
  type CodexServer,
  codexBlock,
  codexTableText,
  currentServer,
  withCodexBlock,
} from '../codex-config.js'
import type { Context } from '../context.js'
import { runtimeCommand, shellQuote } from '../runtime.js'
import { c, confirm, out, step } from '../ui.js'

export async function runMcp(): Promise<void> {
  await runStdioServer({ client: LocalApiClient.forPaths(resolvePaths()) })
  process.exit(0)
}

/** Variables Codex must forward to the MCP server so Orcagram can tell which session calls. */
const FORWARDED_ENV = CALLER_ENV_KEYS.filter((k) => k.startsWith('ORCA_') || k === 'TERM_PROGRAM')

/** What agents must run: the installed runtime, plus the data folder when it is not the default. */
export interface McpLaunch {
  command: string
  args: string[]
  /** Fixed environment for the server (only ORCAGRAM_HOME, never a secret). */
  env: Record<string, string>
}

export function mcpLaunch(paths: OrcagramPaths, env: NodeJS.ProcessEnv = process.env): McpLaunch {
  const { command, args } = runtimeCommand(paths)
  return {
    command,
    args: [...args, 'mcp'],
    env: env.ORCAGRAM_HOME ? { ORCAGRAM_HOME: path.resolve(paths.home) } : {},
  }
}

function codexServer(launch: McpLaunch): CodexServer {
  return { command: launch.command, args: launch.args, env_vars: [...FORWARDED_ENV], env: launch.env }
}

function codexConfigFile(): string {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml')
}

/** The file a path names once its symlinks are followed, even when the last target does not exist yet. */
export function linkTarget(file: string): string {
  let current = file
  for (let hops = 0; hops < 40; hops++) {
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return current
      throw err
    }
    if (!stat.isSymbolicLink()) return fs.realpathSync(current)
    current = path.resolve(path.dirname(current), fs.readlinkSync(current))
  }
  throw new Error(`Too many symbolic links: ${file}`)
}

function backupName(file: string): string {
  return `${file}.orcagram-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`
}

async function installCodex(launch: McpLaunch, yes: boolean, dryRun: boolean): Promise<void> {
  const configured = codexConfigFile()
  // A config kept in dotfiles is a symlink: edit the file it points to and keep the link.
  const file = linkTarget(configured)
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const block = codexBlock(codexServer(launch))
  if (isDeepStrictEqual(currentServer(current), currentServer(block))) {
    step('ok', 'Codex', `already configured in ${configured}`)
    return
  }
  const updated = withCodexBlock(current, block)
  const old = codexTableText(current)
  out(`${c.bold('Codex')}: ${old ? 'update' : 'add'} [mcp_servers.orcagram] in ${configured}`)
  if (old) out(c.red(old.replace(/^/gm, '- ')))
  out(c.green(block.trimEnd().replace(/^/gm, '+ ')))
  if (dryRun) return
  if (!yes && !(await confirm('Apply?'))) {
    step('skip', 'Codex', 'left unchanged')
    return
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const backup = current ? backupName(file) : null
  if (backup) fs.copyFileSync(file, backup)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, updated, { mode: current ? fs.statSync(file).mode & 0o777 : 0o600 })
  fs.renameSync(tmp, file)
  step('ok', 'Codex', `configured${backup ? ` (backup: ${backup})` : ''}`)
}

/** The `orcagram` entry as `claude mcp get orcagram` prints it. */
export interface ClaudeEntry {
  /** `user`, `local` or `project`. */
  scope: string | null
  command: string | null
  args: string | null
  env: Record<string, string>
}

export function parseClaudeEntry(output: string): ClaudeEntry {
  const field = (name: string) =>
    new RegExp(`^\\s*${name}:[ \\t]*(.*)$`, 'm').exec(output)?.[1]?.trim() ?? null
  const env: Record<string, string> = {}
  const block = /^\s*Environment:\s*\n((?:[ \t]+\S.*\n?)*)/m.exec(output)?.[1] ?? ''
  for (const line of block.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (m) env[m[1]!] = m[2]!
  }
  const scope = field('Scope')?.split(' ')[0]?.toLowerCase() ?? null
  return { scope, command: field('Command'), args: field('Args'), env }
}

/** Whether the entry runs exactly this launch: command, arguments and the whole environment. */
export function claudeEntryMatches(entry: ClaudeEntry, launch: McpLaunch): boolean {
  return (
    entry.command === launch.command &&
    entry.args === launch.args.join(' ') &&
    isDeepStrictEqual(entry.env, launch.env)
  )
}

async function installClaude(launch: McpLaunch, yes: boolean, dryRun: boolean): Promise<void> {
  const claude = which('claude')
  if (!claude) {
    step('skip', 'Claude Code', '`claude` not found on PATH')
    return
  }
  const existing = spawnSync(claude, ['mcp', 'get', 'orcagram'], { encoding: 'utf8' })
  const present = existing.status === 0
  const entry = present ? parseClaudeEntry(existing.stdout) : null
  if (entry && entry.scope !== 'user') {
    // A local or project entry wins over the user one Orcagram manages; it is not Orcagram's to change.
    step(
      'warn',
      'Claude Code',
      `an orcagram entry in its ${entry.scope ?? 'other'} config takes precedence; remove it (claude mcp remove --scope ${entry.scope ?? 'local'} orcagram) and run this again`,
    )
    return
  }
  if (entry && claudeEntryMatches(entry, launch)) {
    step('ok', 'Claude Code', 'already configured')
    return
  }
  // Claude Code passes its environment (ORCA_PANE_KEY, …) to stdio MCP servers as is. The entry
  // goes in as JSON: no option parsing can mistake a value for a name.
  const json = JSON.stringify({ type: 'stdio', command: launch.command, args: launch.args, env: launch.env })
  const addArgs = ['mcp', 'add-json', '--scope', 'user', 'orcagram', json]
  const shown = (args: string[]) => args.map(shellQuote).join(' ')
  out(`${c.bold('Claude Code')}: ${present ? 'the orcagram entry runs another command; replace it:' : ''}`)
  if (present) out(c.green(`  claude mcp remove --scope user orcagram`))
  out(c.green(`  claude ${shown(addArgs)}`))
  if (dryRun) return
  if (!yes && !(await confirm('Run it?'))) {
    step('skip', 'Claude Code', 'left unchanged')
    return
  }
  if (present) {
    const r = spawnSync(claude, ['mcp', 'remove', '--scope', 'user', 'orcagram'], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`claude mcp remove failed: ${(r.stderr || r.stdout).trim()}`)
  }
  const r = spawnSync(claude, addArgs, { encoding: 'utf8' })
  if (r.status !== 0)
    throw new Error(
      `claude mcp add-json failed: ${(r.stderr || r.stdout).trim()}${present ? `\nThe old entry was removed; add it with: claude ${shown(addArgs)}` : ''}`,
    )
  step('ok', 'Claude Code', 'configured for all projects (user scope)')
}

export async function runMcpInstall(
  ctx: Context,
  opts: { client: string; yes: boolean; dryRun: boolean },
): Promise<void> {
  const launch = mcpLaunch(ctx.paths)
  const clients = opts.client === 'all' ? ['claude', 'codex'] : [opts.client]
  for (const client of clients) {
    if (client === 'claude') await installClaude(launch, opts.yes, opts.dryRun)
    else if (client === 'codex') await installCodex(launch, opts.yes, opts.dryRun)
    else throw new Error(`Unknown client "${client}" (claude, codex or all)`)
  }
  out(
    c.dim(
      'Agents started from now on get the tools; running sessions need a restart (or /mcp in Claude Code).',
    ),
  )
}

const INSTRUCTIONS = {
  en: `## Telegram (Orcagram)

The user follows your work in Telegram on their phone.

- When a task is done, fails in a way you cannot fix, or needs their decision, tell them with the
  \`notify_user\` MCP tool or \`orcagram notify --type success "Done: <one-line summary>"\`
  (types: success, error, warning, question, info). One message per real event; never stream progress.
- When you are blocked on a decision, ask with the \`ask_user\` MCP tool or
  \`orcagram ask "Question?" --option Yes --option No --wait 600\` (prints the answer; exit code 2 = no answer yet).
- Their Telegram replies arrive in this terminal as a new prompt starting with "(Telegram reply to: …)".
`,
  ru: `## Telegram (Orcagram)

Пользователь следит за работой в Telegram с телефона.

- Когда задача готова, сломалась так, что сам не починишь, или нужно решение — сообщи через MCP-инструмент
  \`notify_user\` или \`orcagram notify --type success "Готово: <итог в одну строку>"\`
  (типы: success, error, warning, question, info). Одно сообщение на одно реальное событие, без потока прогресса.
- Если без решения пользователя дальше нельзя — спроси через \`ask_user\` или
  \`orcagram ask "Вопрос?" --option Да --option Нет --wait 600\` (печатает ответ; код выхода 2 — ответа ещё нет).
- Ответы из Telegram приходят в этот терминал новым сообщением, которое начинается с "(Telegram reply to: …)".
`,
} as const

export function runInstructions(lang: string): void {
  const text = lang === 'ru' ? INSTRUCTIONS.ru : INSTRUCTIONS.en
  out(text)
}
