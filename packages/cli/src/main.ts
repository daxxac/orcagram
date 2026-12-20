import { type ParseArgsConfig, parseArgs } from 'node:util'
import { errorMessage, isOrcagramError, ORCAGRAM_VERSION } from '@orcagram/shared'
import { runAsk, runNotify, runReply } from './commands/agent.js'
import { runDemo } from './commands/demo.js'
import { runDoctor } from './commands/doctor.js'
import {
  runLogs,
  runProjectSet,
  runProjects,
  runSessions,
  runStatus,
  runSync,
  runWaiting,
} from './commands/info.js'
import { runInit } from './commands/init.js'
import { runInstructions, runMcp, runMcpInstall } from './commands/mcp.js'
import { runPluginInstall } from './commands/plugin.js'
import { runDaemon, runRestart, runStart, runStop, runUninstall } from './commands/service.js'
import { runVoiceKey } from './commands/voice.js'
import { type Context, createContext } from './context.js'
import { c, err, out } from './ui.js'

type Options = NonNullable<ParseArgsConfig['options']>
type Values = Record<string, string | boolean | string[] | undefined>

interface Command {
  usage: string
  summary: string
  options?: Options
  run(values: Values, positionals: string[], ctx: Context): Promise<void>
}

const str = (v: Values[string]) => (typeof v === 'string' ? v : undefined)
const list = (v: Values[string]) => (Array.isArray(v) ? v : [])
function int(v: Values[string], name: string, fallback: number): number {
  if (v === undefined) return fallback
  const n = Number(v)
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} needs a whole number of seconds/lines`)
  return n
}
function lang(v: Values[string]): 'en' | 'ru' {
  const value = str(v) ?? 'en'
  if (value !== 'en' && value !== 'ru') throw new Error('--lang is en or ru')
  return value
}

const COMMANDS: Record<string, Command> = {
  init: {
    usage: 'init [--token-stdin] [--chat-id ID] [--owner-id ID] [--exclude GLOB]… [--yes]',
    summary: 'Connect your bot and group, install the background service',
    options: {
      'token-stdin': { type: 'boolean' },
      'chat-id': { type: 'string' },
      'owner-id': { type: 'string', multiple: true },
      locale: { type: 'string' },
      'take-over-webhook': { type: 'boolean' },
      exclude: { type: 'string', multiple: true },
      'no-voice': { type: 'boolean' },
      'no-service': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
    },
    run: (v, _p, ctx) =>
      runInit(ctx, {
        tokenStdin: v['token-stdin'] === true,
        chatId: str(v['chat-id']),
        ownerIds: list(v['owner-id']),
        locale: v.locale === undefined ? undefined : lang(v.locale),
        takeOverWebhook: v['take-over-webhook'] === true,
        exclude: list(v.exclude),
        voice: v['no-voice'] ? false : undefined,
        service: v['no-service'] !== true,
        yes: v.yes === true,
      }),
  },
  start: {
    usage: 'start',
    summary: 'Install (or update) and start the background service',
    run: (_v, _p, ctx) => runStart(ctx),
  },
  stop: { usage: 'stop', summary: 'Stop the background service', run: (_v, _p, ctx) => runStop(ctx) },
  restart: {
    usage: 'restart',
    summary: 'Restart the background service',
    run: (_v, _p, ctx) => runRestart(ctx),
  },
  status: {
    usage: 'status',
    summary: 'Telegram, Orca and agents at a glance',
    run: (_v, _p, ctx) => runStatus(ctx),
  },
  doctor: {
    usage: 'doctor [--fix]',
    summary: 'Check the whole setup and explain what to fix',
    options: { fix: { type: 'boolean' } },
    run: (v, _p, ctx) => runDoctor(ctx, v.fix === true),
  },
  sync: {
    usage: 'sync',
    summary: 'Create and rename project topics now',
    run: (_v, _p, ctx) => runSync(ctx),
  },
  notify: {
    usage: 'notify [message|-] [--type T] [--title T] [--file PATH]… [--silent|--loud]',
    summary: 'Send a message to this project’s topic (for agents)',
    options: {
      type: { type: 'string', short: 't' },
      title: { type: 'string' },
      file: { type: 'string', short: 'f', multiple: true },
      priority: { type: 'string' },
      silent: { type: 'boolean' },
      loud: { type: 'boolean' },
      project: { type: 'string' },
      session: { type: 'string' },
      'dedupe-key': { type: 'string' },
    },
    run: (v, p, ctx) =>
      runNotify(ctx, {
        words: p,
        type: str(v.type),
        title: str(v.title),
        files: list(v.file),
        priority: str(v.priority),
        silent: v.silent === true,
        loud: v.loud === true,
        project: str(v.project),
        session: str(v.session),
        dedupeKey: str(v['dedupe-key']),
      }),
  },
  ask: {
    usage: 'ask <question> [--option LABEL[=VALUE]]… [--wait SECONDS] [--approval]',
    summary: 'Ask the user; prints the answer (exit 2: no answer yet)',
    options: {
      option: { type: 'string', short: 'o', multiple: true },
      wait: { type: 'string', short: 'w' },
      title: { type: 'string' },
      approval: { type: 'boolean' },
    },
    run: (v, p, ctx) =>
      runAsk(ctx, {
        words: p,
        options: list(v.option),
        title: str(v.title),
        wait: int(v.wait, 'wait', 0),
        approval: v.approval === true,
      }),
  },
  reply: {
    usage: 'reply <question-id> [--wait SECONDS]',
    summary: 'Get the answer to an earlier question',
    options: { wait: { type: 'string', short: 'w' } },
    run: async (v, p, ctx) => {
      if (!p[0]) throw new Error('Usage: orcagram reply <question-id> [--wait SECONDS]')
      await runReply(ctx, p[0], int(v.wait, 'wait', 0))
    },
  },
  waiting: { usage: 'waiting', summary: 'Who is waiting for me?', run: (_v, _p, ctx) => runWaiting(ctx) },
  sessions: {
    usage: 'sessions [--all]',
    summary: 'Agents Orcagram can reach',
    options: { all: { type: 'boolean', short: 'a' } },
    run: (v, _p, ctx) => runSessions(ctx, v.all === true),
  },
  projects: {
    usage: 'projects [set <project> --mode topic|general|off --emoji E --topic-title T --thread-id N]',
    summary: 'Projects and their topics',
    options: {
      mode: { type: 'string' },
      emoji: { type: 'string' },
      'topic-title': { type: 'string' },
      'thread-id': { type: 'string' },
    },
    run: async (v, p, ctx) => {
      if (p.length === 0) return runProjects(ctx)
      if (p[0] !== 'set' || !p[1]) throw new Error('Usage: orcagram projects set <project> [--mode …]')
      await runProjectSet(ctx, p.slice(1).join(' '), {
        mode: str(v.mode),
        emoji: str(v.emoji),
        topicTitle: str(v['topic-title']),
        threadId: str(v['thread-id']),
      })
    },
  },
  logs: {
    usage: 'logs [-f] [-n LINES]',
    summary: 'Show the service log',
    options: { follow: { type: 'boolean', short: 'f' }, lines: { type: 'string', short: 'n' } },
    run: (v, _p, ctx) => runLogs(ctx, int(v.lines, 'lines', 50), v.follow === true),
  },
  mcp: {
    usage: 'mcp | mcp install [--client claude|codex|all] [--dry-run] [--yes]',
    summary: 'MCP server for agents; `mcp install` adds it to Claude Code and Codex',
    options: {
      client: { type: 'string' },
      'dry-run': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
    },
    run: async (v, p, ctx) => {
      if (p.length === 0) return runMcp()
      if (p[0] !== 'install') throw new Error(`Unknown: orcagram mcp ${p[0]}`)
      await runMcpInstall(ctx, {
        client: str(v.client) ?? 'all',
        yes: v.yes === true,
        dryRun: v['dry-run'] === true,
      })
    },
  },
  plugin: {
    usage: 'plugin install',
    summary: 'Install the Orcagram plugin in Orca (resume sessions, instant status)',
    run: async (_v, p, ctx) => {
      if (p[0] !== 'install') throw new Error('Usage: orcagram plugin install')
      await runPluginInstall(ctx)
    },
  },
  voice: {
    usage: 'voice key [--stdin]',
    summary: 'Store the API key of the openai-api voice engine (Keychain)',
    options: { stdin: { type: 'boolean' } },
    run: async (v, p, ctx) => {
      if (p[0] !== 'key') throw new Error('Usage: orcagram voice key [--stdin]')
      await runVoiceKey(ctx, v.stdin === true)
    },
  },
  instructions: {
    usage: 'instructions [--lang en|ru]',
    summary: 'A snippet for AGENTS.md / CLAUDE.md',
    options: { lang: { type: 'string' } },
    run: async (v) => runInstructions(lang(v.lang)),
  },
  uninstall: {
    usage: 'uninstall [--purge] [--yes]',
    summary: 'Remove the service (--purge: settings, database and token too)',
    options: { purge: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } },
    run: (v, _p, ctx) => runUninstall(ctx, v.purge === true, v.yes === true),
  },
  demo: {
    usage: 'demo [--lang en|ru] [--fast]',
    summary: 'A scripted tour with a pretend Orca and Telegram (no tokens needed)',
    options: { lang: { type: 'string' }, fast: { type: 'boolean' } },
    run: (v) => runDemo({ locale: lang(v.lang), fast: v.fast === true }),
  },
  daemon: { usage: 'daemon', summary: 'Run the service in the foreground', run: () => runDaemon() },
  version: { usage: 'version', summary: 'Print the version', run: async () => out(ORCAGRAM_VERSION) },
}

const GROUPS: Array<[string, string[]]> = [
  ['Setup', ['init', 'doctor', 'mcp', 'plugin', 'voice', 'instructions', 'uninstall']],
  ['Service', ['start', 'stop', 'restart', 'status', 'logs', 'sync']],
  ['For agents', ['notify', 'ask', 'reply']],
  ['Overview', ['waiting', 'sessions', 'projects']],
  ['Other', ['demo', 'daemon', 'version']],
]

function help(): void {
  out(`${c.bold('orcagram')} ${ORCAGRAM_VERSION} — Telegram for your Orca agents\n`)
  out(`Usage: orcagram <command> [options]   (add --json for machine-readable output)\n`)
  for (const [group, names] of GROUPS) {
    out(c.bold(group))
    for (const name of names) out(`  ${name.padEnd(13)} ${COMMANDS[name]!.summary}`)
    out('')
  }
  out(`orcagram <command> --help shows the options of a command.`)
}

function hint(e: unknown): string | null {
  if (isOrcagramError(e, 'daemon_unreachable'))
    return 'Orcagram is not running: `orcagram start` (or `orcagram init` the first time)'
  if (isOrcagramError(e, 'not_configured')) return 'Orcagram is not set up yet: `orcagram init`'
  if (isOrcagramError(e, 'incompatible_api'))
    return 'The running service is another version: `orcagram start` updates it'
  return null
}

export async function main(argv: string[]): Promise<void> {
  const [name, ...rest] = argv
  if (!name || name === 'help' || name === '--help' || name === '-h') return help()
  if (name === '--version' || name === '-v') return out(ORCAGRAM_VERSION)
  const command = COMMANDS[name]
  if (!command) {
    err(`Unknown command "${name}". Run orcagram help.`)
    process.exitCode = 64
    return
  }
  let parsed: { values: Values; positionals: string[] }
  try {
    parsed = parseArgs({
      args: rest,
      options: { ...command.options, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
      strict: true,
    }) as { values: Values; positionals: string[] }
  } catch (e) {
    err(`${errorMessage(e)}\nUsage: orcagram ${command.usage}`)
    process.exitCode = 64
    return
  }
  if (parsed.values.help) {
    out(`Usage: orcagram ${command.usage}\n\n${command.summary}`)
    return
  }
  const ctx = createContext(parsed.values.json === true)
  try {
    await command.run(parsed.values, parsed.positionals, ctx)
  } catch (e) {
    if (ctx.json) err(JSON.stringify({ ok: false, error: { message: errorMessage(e) } }))
    else err(`${c.red('error:')} ${errorMessage(e)}`)
    const tip = hint(e)
    if (tip && !ctx.json) err(tip)
    process.exitCode = 1
  }
}
