import {
  type Health,
  isOrcagramError,
  LocalApiClient,
  type OrcagramPaths,
  resolvePaths,
  sleep,
} from '@orcagram/shared'

export interface Context {
  paths: OrcagramPaths
  client: LocalApiClient
  json: boolean
}

export function createContext(json: boolean): Context {
  const paths = resolvePaths()
  return { paths, client: LocalApiClient.forPaths(paths), json }
}

/** Waits until the daemon answers (and, when asked, is configured). */
export async function waitForDaemon(
  client: LocalApiClient,
  options: { timeoutMs?: number; configured?: boolean; replacing?: number } = {},
): Promise<Health> {
  const deadline = Date.now() + (options.timeoutMs ?? 20_000)
  let last: unknown = null
  while (Date.now() < deadline) {
    try {
      const health = await client.health({ timeoutMs: 2_000 })
      // After a restart, the old process may still answer for a moment.
      if (health.pid === options.replacing) last = new Error('the previous daemon is still stopping')
      else if (!options.configured || health.configured) return health
      else
        last = new Error(
          `the daemon runs but could not start with its settings${health.lastError ? `: ${health.lastError}` : ''} (see \`orcagram doctor\`)`,
        )
    } catch (err) {
      if (isOrcagramError(err, 'incompatible_api')) throw err
      last = err
    }
    await sleep(300)
  }
  throw last instanceof Error ? last : new Error('The daemon did not start in time')
}

export async function daemonHealth(client: LocalApiClient): Promise<Health | null> {
  try {
    return await client.health({ timeoutMs: 2_000 })
  } catch (err) {
    if (isOrcagramError(err, 'daemon_unreachable')) return null
    throw err
  }
}
