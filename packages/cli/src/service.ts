import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { type OrcagramPaths, resolvePaths } from '@orcagram/shared'
import type { RuntimeInfo } from './runtime.js'

/** The background service: a per-user launchd agent on macOS. */
export const SERVICE_LABEL = 'orcagram'

export function plistPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
}

function domain(): string {
  return `gui/${process.getuid?.() ?? 0}`
}

function xml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Directories launchd's bare PATH lacks but agents' tools usually live in. */
const SYSTEM_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']

/**
 * PATH for the service, built only from where the tools it runs are installed (Node.js, the Orca
 * CLI, Whisper, ffmpeg) and the system directories. It never copies the PATH of whichever shell ran
 * `orcagram start`: that differs between terminals, and every difference would rewrite the plist
 * and restart the service.
 */
export function servicePath(node: string, tools: ReadonlyArray<string | null | undefined> = []): string {
  const dirs = [node, ...tools]
    .filter((t): t is string => typeof t === 'string' && path.isAbsolute(t))
    .map((t) => path.dirname(t))
  return [...dirs, ...SYSTEM_DIRS]
    .filter((d, i, all) => all.indexOf(d) === i && fs.existsSync(d))
    .join(path.delimiter)
}

export interface ServiceOptions {
  /** Absolute paths of the executables the daemon runs (orca, whisper, ffmpeg). */
  tools?: ReadonlyArray<string | null | undefined>
}

/**
 * The plist for this runtime and data folder. It depends on nothing else of the calling shell, so
 * it comes out the same from every terminal and `start` restarts the service only for real changes.
 */
export function renderPlist(
  runtime: RuntimeInfo,
  paths: OrcagramPaths,
  options: ServiceOptions = {},
): string {
  const vars: Record<string, string> = {
    PATH: servicePath(runtime.node, options.tools),
    HOME: os.homedir(),
    // UTF-8 for the tools the daemon runs; Orcagram's own language is `locale` in config.json.
    LANG: 'en_US.UTF-8',
  }
  // A data folder other than the default (ORCAGRAM_HOME) must reach the service, as an absolute
  // path: launchd starts it in `/`.
  const home = path.resolve(paths.home)
  if (home !== resolvePaths({ env: {} }).home) vars.ORCAGRAM_HOME = home
  const envXml = Object.entries(vars)
    .map(([k, v]) => `      <key>${xml(k)}</key>\n      <string>${xml(v)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${SERVICE_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(runtime.node)}</string>
      <string>${xml(runtime.script)}</string>
      <string>daemon</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    <string>${xml(path.join(paths.logDir, 'service.out.log'))}</string>
    <key>StandardErrorPath</key>
    <string>${xml(path.join(paths.logDir, 'service.err.log'))}</string>
  </dict>
</plist>
`
}

function launchctl(args: string[]): { status: number; output: string } {
  const r = spawnSync('/bin/launchctl', args, { encoding: 'utf8' })
  return { status: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}

export interface ServiceState {
  supported: boolean
  installed: boolean
  loaded: boolean
  running: boolean
  pid: number | null
  plist: string | null
}

export function serviceState(): ServiceState {
  if (process.platform !== 'darwin')
    return { supported: false, installed: false, loaded: false, running: false, pid: null, plist: null }
  const plist = plistPath()
  const installed = fs.existsSync(plist)
  const r = launchctl(['print', `${domain()}/${SERVICE_LABEL}`])
  const loaded = r.status === 0
  const pid = loaded ? Number(/\bpid = (\d+)/.exec(r.output)?.[1] ?? Number.NaN) : Number.NaN
  const running = loaded && /\bstate = running\b/.test(r.output)
  return {
    supported: true,
    installed,
    loaded,
    running,
    pid: Number.isFinite(pid) ? pid : null,
    plist: installed ? plist : null,
  }
}

function requireMac(): void {
  if (process.platform !== 'darwin')
    throw new Error(
      'Background service management is available on macOS for now. Run `orcagram daemon` under your own service manager.',
    )
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits until launchd has finished unloading the service: bootstrapping it earlier fails with EIO. */
async function waitUnloaded(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (serviceState().loaded) {
    if (Date.now() > deadline) throw new Error('launchd did not unload the previous Orcagram service in time')
    await sleep(200)
  }
}

function bootstrap(): void {
  const r = launchctl(['bootstrap', domain(), plistPath()])
  if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${r.output}`)
}

/**
 * Makes the launchd agent match this runtime and run: writes the plist, reloads it when it
 * changed, loads it when it is not loaded, starts it when it is loaded but stopped (after
 * `kill` or a clean exit KeepAlive does not restart). Returns whether a new daemon was started.
 */
export async function ensureService(
  runtime: RuntimeInfo,
  paths: OrcagramPaths,
  options: ServiceOptions = {},
): Promise<{ started: boolean }> {
  requireMac()
  fs.mkdirSync(paths.logDir, { recursive: true, mode: 0o700 })
  const plist = plistPath()
  fs.mkdirSync(path.dirname(plist), { recursive: true })
  const content = renderPlist(runtime, paths, options)
  const changed = !fs.existsSync(plist) || fs.readFileSync(plist, 'utf8') !== content
  if (changed) fs.writeFileSync(plist, content, { mode: 0o644 })
  let state = serviceState()
  if (state.loaded && changed) {
    const r = launchctl(['bootout', `${domain()}/${SERVICE_LABEL}`])
    if (r.status !== 0 && serviceState().loaded) throw new Error(`launchctl bootout failed: ${r.output}`)
    await waitUnloaded()
    state = serviceState()
  }
  if (!state.loaded) {
    // RunAtLoad starts the daemon as soon as the agent is loaded.
    bootstrap()
    return { started: true }
  }
  if (!state.running) {
    const r = launchctl(['kickstart', `${domain()}/${SERVICE_LABEL}`])
    if (r.status !== 0) throw new Error(`launchctl kickstart failed: ${r.output}`)
    return { started: true }
  }
  return { started: false }
}

export function stopService(): boolean {
  requireMac()
  const state = serviceState()
  if (!state.loaded) return false
  const r = launchctl(['bootout', `${domain()}/${SERVICE_LABEL}`])
  if (r.status !== 0 && serviceState().loaded) throw new Error(`launchctl bootout failed: ${r.output}`)
  return true
}

/** Restarts the running daemon in place (`kickstart -k`), e.g. to load an updated runtime. */
export function restartService(): void {
  requireMac()
  if (!serviceState().loaded) throw new Error('The service is not loaded: run `orcagram start`')
  const r = launchctl(['kickstart', '-k', `${domain()}/${SERVICE_LABEL}`])
  if (r.status !== 0) throw new Error(`launchctl kickstart failed: ${r.output}`)
}

export function uninstallService(): boolean {
  if (process.platform !== 'darwin') return false
  stopService()
  const plist = plistPath()
  if (!fs.existsSync(plist)) return false
  fs.rmSync(plist)
  return true
}
