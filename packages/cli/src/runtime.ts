import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ORCAGRAM_VERSION, type OrcagramPaths } from '@orcagram/shared'

declare const __ORCAGRAM_BUNDLE__: boolean | undefined

/** The bundled single-file CLI this process runs from, or null when running from sources. */
export function currentBundle(): string | null {
  if (typeof __ORCAGRAM_BUNDLE__ === 'undefined' || !__ORCAGRAM_BUNDLE__) return null
  return fileURLToPath(import.meta.url)
}

export interface RuntimeInfo {
  node: string
  script: string
  version: string
  /** The installed code changed: a running daemon must restart to use it. */
  changed?: boolean
}

export function runtimePaths(paths: OrcagramPaths): {
  dir: string
  script: string
  versionFile: string
  nodeFile: string
} {
  const dir = path.join(paths.home, 'runtime')
  return {
    dir,
    script: path.join(dir, 'orcagram.mjs'),
    versionFile: path.join(dir, 'VERSION'),
    nodeFile: path.join(dir, 'NODE'),
  }
}

/**
 * The running Node.js binary under a path that survives upgrades: package managers run node from
 * versioned directories (Homebrew's Cellar/node/25.9.0/…) and replace them on upgrade, while the
 * `node` on PATH that points there keeps working.
 */
export function stableNodePath(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): string {
  const current = fs.realpathSync(execPath)
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue
    const candidate = path.join(dir, 'node')
    if (fs.existsSync(candidate) && fs.realpathSync(candidate) === current) return candidate
  }
  return execPath
}

/** The Node.js binary recorded at install: services and agent configs keep using it. */
function recordedNode(paths: OrcagramPaths): string {
  const file = runtimePaths(paths).nodeFile
  const node = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : ''
  return node && fs.existsSync(node) ? node : stableNodePath()
}

export function installedRuntimeVersion(paths: OrcagramPaths): string | null {
  try {
    return fs.readFileSync(runtimePaths(paths).versionFile, 'utf8').trim()
  } catch (err) {
    // Not installed yet; any other failure is worth seeing.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/**
 * Copies the running bundle into Orcagram's data directory, so the background service and agent
 * integrations keep working after an `npx` cache is cleaned or the package is upgraded.
 */
export function installRuntime(paths: OrcagramPaths): RuntimeInfo {
  const bundle = currentBundle()
  const rt = runtimePaths(paths)
  if (!bundle) {
    if (fs.existsSync(rt.script))
      return { node: recordedNode(paths), script: rt.script, version: installedRuntimeVersion(paths) ?? '?' }
    throw new Error('Running from sources: build the CLI first (pnpm build), then run dist/orcagram.mjs')
  }
  fs.mkdirSync(rt.dir, { recursive: true, mode: 0o700 })
  let changed = false
  if (path.resolve(bundle) !== path.resolve(rt.script)) {
    const code = fs.readFileSync(bundle)
    changed = !fs.existsSync(rt.script) || !fs.readFileSync(rt.script).equals(code)
    if (changed) {
      const tmp = `${rt.script}.${process.pid}.tmp`
      fs.writeFileSync(tmp, code, { mode: 0o700 })
      fs.renameSync(tmp, rt.script)
    }
  }
  const node = stableNodePath()
  fs.writeFileSync(rt.versionFile, `${ORCAGRAM_VERSION}\n`, { mode: 0o600 })
  fs.writeFileSync(rt.nodeFile, `${node}\n`, { mode: 0o600 })
  return { node, script: rt.script, version: ORCAGRAM_VERSION, changed }
}

const SHIM_MARKER = '# orcagram shim'

export interface ShimResult {
  path: string | null
  installed: boolean
  reason: string
}

/**
 * Puts an `orcagram` command on PATH for agents (`~/.local/bin`, when that directory is on PATH).
 * A file there that Orcagram did not write is left alone.
 */
export function installShim(
  runtime: RuntimeInfo,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): ShimResult {
  const dir = path.join(home, '.local', 'bin')
  const onPath = (env.PATH ?? '').split(path.delimiter).some((p) => path.resolve(p) === dir)
  if (!onPath) return { path: null, installed: false, reason: `${dir} is not on PATH` }
  const target = path.join(dir, 'orcagram')
  if (fs.existsSync(target) && !fs.readFileSync(target, 'utf8').includes(SHIM_MARKER))
    return { path: target, installed: false, reason: `${target} exists and was not created by Orcagram` }
  const content = `#!/bin/sh\n${SHIM_MARKER}\nexec ${shellQuote(runtime.node)} ${shellQuote(runtime.script)} "$@"\n`
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(target, content, { mode: 0o755 })
  return { path: target, installed: true, reason: 'installed' }
}

export function removeShim(home: string = os.homedir()): string | null {
  const target = path.join(home, '.local', 'bin', 'orcagram')
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf8').includes(SHIM_MARKER)) {
    fs.rmSync(target)
    return target
  }
  return null
}

/** Command line that starts this Orcagram from agent configs (MCP) and services. */
export function runtimeCommand(paths: OrcagramPaths): { command: string; args: string[] } {
  const rt = runtimePaths(paths)
  if (!fs.existsSync(rt.script))
    throw new Error('Orcagram is not installed yet: run `orcagram init` (or `orcagram start`)')
  return { command: recordedNode(paths), args: [rt.script] }
}

/**
 * The oldest Node.js Orcagram runs on: 22.16 is the first whose `node:sqlite` has
 * `isTransaction` and honours the busy `timeout` (keep in step with `engines.node`).
 */
export const MIN_NODE = [22, 16] as const

export function nodeSupported(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
}

export const MIN_NODE_TEXT = `${MIN_NODE[0]}.${MIN_NODE[1]}`

/** One POSIX shell word, quoted so the shell reads it back unchanged. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_/.:=@%+-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`
}
