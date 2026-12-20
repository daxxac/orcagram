import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Written next to the worker by `orcagram plugin install`: the data folder of the Orcagram that installed it. */
export const HOME_FILE = 'orcagram-home.json'

/**
 * The Orcagram data folder this plugin belongs to. Orca starts the worker with its own environment,
 * which lacks the ORCAGRAM_HOME of a custom setup, so the installer records the folder in
 * `HOME_FILE`; without one (a plugin built by hand) it is the platform default.
 */
export function orcagramHome(workerUrl: string): string | undefined {
  try {
    const text = fs.readFileSync(fileURLToPath(new URL(HOME_FILE, workerUrl)), 'utf8')
    const home = (JSON.parse(text) as { home?: unknown }).home
    return typeof home === 'string' && path.isAbsolute(home) ? home : undefined
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`Unreadable ${HOME_FILE}: ${(err as Error).message}`)
  }
}
