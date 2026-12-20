import { execFile } from 'node:child_process'
import path from 'node:path'
import { isExecutableFile, OrcagramError } from '@orcagram/shared'

/** Error reported by the Orca CLI itself (`{ ok: false, error: { code, message } }`). */
export class OrcaCliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'OrcaCliError'
  }
}

export const DEFAULT_ORCA_BINS = [
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  path.join(process.env.HOME ?? '', 'Applications/Orca.app/Contents/Resources/bin/orca'),
]

/**
 * The `orca` CLI's file name on this platform. On Windows only an `.exe` qualifies: `.cmd` and
 * `.bat` scripts run only through `cmd.exe`, and Orcagram never starts a shell.
 */
function orcaName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'orca.exe' : 'orca'
}

/** Finds the `orca` CLI: the configured path, then PATH, then the app bundle. */
export function resolveOrcaBin(
  configured?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (configured) return isExecutableFile(configured) ? configured : null
  const name = orcaName(platform)
  const dirs = [...(env.PATH ?? '').split(path.delimiter).filter(Boolean), env.ORCA_CLI_BIN_DIR].filter(
    (d): d is string => Boolean(d),
  )
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    if (isExecutableFile(candidate)) return candidate
  }
  return DEFAULT_ORCA_BINS.find(isExecutableFile) ?? null
}

/**
 * The environment the Orca CLI runs with: enough to find the user's Orca, nothing else. Agent
 * hook tokens and terminal identity variables of whoever started the daemon never leak into it.
 */
export function cliEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TMPDIR',
    'SHELL',
    // Where Orca keeps its runtime files on Linux and Windows.
    'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'APPDATA',
    'LOCALAPPDATA',
    'USERPROFILE',
    'SystemRoot',
  ]
  const out: NodeJS.ProcessEnv = {}
  for (const key of keep) if (env[key]) out[key] = env[key]
  return out
}

interface Envelope {
  ok: boolean
  result?: unknown
  error?: { code?: string; message?: string; data?: unknown }
}

export interface OrcaCliOptions {
  bin: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

/** Runs `orca … --json` without a shell; every value is a separate argv entry. */
export class OrcaCli {
  readonly bin: string
  private readonly timeoutMs: number
  private readonly env: NodeJS.ProcessEnv

  constructor(options: OrcaCliOptions) {
    this.bin = options.bin
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.env = options.env ?? cliEnvironment()
  }

  run<T>(args: readonly string[], options: { timeoutMs?: number } = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      execFile(
        this.bin,
        [...args, '--json'],
        {
          timeout: options.timeoutMs ?? this.timeoutMs,
          maxBuffer: 64 * 1024 * 1024,
          env: this.env,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          let envelope: Envelope | null = null
          try {
            envelope = JSON.parse(stdout) as Envelope
          } catch (parseErr) {
            // Not an envelope (a crash, an old Orca, cut output): reported from stderr below.
            if (!(parseErr instanceof SyntaxError)) throw parseErr
          }
          if (envelope && typeof envelope.ok === 'boolean') {
            if (envelope.ok) resolve(envelope.result as T)
            else
              reject(
                new OrcaCliError(
                  envelope.error?.code ?? 'unknown',
                  envelope.error?.message ?? 'Orca CLI error',
                  envelope.error?.data,
                ),
              )
            return
          }
          const detail = (stderr || stdout || (err ? err.message : ''))
            .trim()
            .split('\n')
            .slice(0, 3)
            .join(' ')
          const killed = err && 'killed' in err && err.killed
          reject(
            new OrcagramError(
              killed ? 'timeout' : 'host_unavailable',
              killed
                ? `Orca CLI timed out: orca ${args.slice(0, 2).join(' ')}`
                : `Orca CLI failed: ${detail || 'no output'}`,
            ),
          )
        },
      )
    })
  }
}

/** A value for `--flag=value`: the `=` form keeps values that start with `-` from being read as flags. */
export function flag(name: string, value: string): string {
  return `--${name}=${value}`
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/

/** Ids passed positionally or as handles must look like ids (no option injection, no spaces). */
export function safeId(value: string, what: string): string {
  if (!ID.test(value) || value.length > 300)
    throw new OrcagramError('invalid_request', `Invalid ${what}: ${value}`)
  return value
}
