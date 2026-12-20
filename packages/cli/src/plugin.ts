import fs from 'node:fs'
import path from 'node:path'
import { OrcaCli, OrcaCliError } from '@orcagram/orca-adapter'
import { HOME_FILE } from '@orcagram/orca-plugin/home'
import type { OrcagramPaths } from '@orcagram/shared'

declare const __ORCAGRAM_PLUGIN_FILES__: Record<string, string> | undefined

/**
 * The Orca plugin's files (manifest and bundled worker). The published CLI carries them inline;
 * from sources they are built on the fly with the plugin package's own build.
 */
export async function pluginFiles(): Promise<Record<string, string>> {
  if (typeof __ORCAGRAM_PLUGIN_FILES__ !== 'undefined') return __ORCAGRAM_PLUGIN_FILES__
  const { buildPluginFiles } = await import('@orcagram/orca-plugin/build')
  return buildPluginFiles()
}

export function pluginDir(paths: OrcagramPaths): string {
  return path.join(paths.home, 'orca-plugin')
}

/** Writes the plugin folder Orca installs from; returns whether anything changed. */
export async function writePluginFolder(paths: OrcagramPaths): Promise<{ dir: string; changed: boolean }> {
  const dir = pluginDir(paths)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  let changed = false
  // Orca starts the worker without this shell's ORCAGRAM_HOME: tell it where this Orcagram lives.
  const files = {
    ...(await pluginFiles()),
    [HOME_FILE]: `${JSON.stringify({ home: path.resolve(paths.home) })}\n`,
  }
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name)
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) continue
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.renameSync(tmp, file)
    changed = true
  }
  return { dir, changed }
}

export interface ApprovalRequest {
  pluginKey: string
  version: string
  fingerprint: string
  /** What Orca grants, as Orca words it. */
  grants: string[]
}

export type InstallOutcome =
  { status: 'installed'; pluginKey: string } | { status: 'approval'; request: ApprovalRequest }

interface ApprovalData {
  pluginKey?: string
  version?: string
  approvalFingerprint?: string
  grants?: { executionDescription?: string; capabilities?: Array<{ description?: string }> }
}

/**
 * `orca plugin install <dir>`. Orca refuses code plugins until the person approves exactly these
 * files and this access; that request comes back for the caller to show, never approved here.
 */
export async function installPlugin(orcaBin: string, dir: string, approve?: string): Promise<InstallOutcome> {
  const cli = new OrcaCli({ bin: orcaBin, timeoutMs: 120_000 })
  try {
    const r = await cli.run<{ pluginKey?: string; plugin?: { pluginKey?: string } }>([
      'plugin',
      'install',
      dir,
      ...(approve ? [`--approve=${approve}`] : []),
    ])
    return { status: 'installed', pluginKey: r.pluginKey ?? r.plugin?.pluginKey ?? 'local.orcagram' }
  } catch (e) {
    if (e instanceof OrcaCliError && (e.code === 'approval_required' || e.code === 'approval_stale')) {
      const data = (e.data ?? {}) as ApprovalData
      if (!data.approvalFingerprint) throw e
      return {
        status: 'approval',
        request: {
          pluginKey: data.pluginKey ?? 'local.orcagram',
          version: data.version ?? '?',
          fingerprint: data.approvalFingerprint,
          grants: [
            data.grants?.executionDescription,
            ...(data.grants?.capabilities ?? []).map((c) => c.description),
          ].filter((g): g is string => Boolean(g)),
        },
      }
    }
    throw e
  }
}
