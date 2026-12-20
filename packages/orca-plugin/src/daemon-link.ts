import {
  type BridgeCommand,
  type BridgeCommandResult,
  type HostEvent,
  LocalApiClient,
  resolvePaths,
} from '@orcagram/shared'
import type { DaemonLink } from './bridge.js'

/** The daemon's local API, reached the way the CLI and the MCP server reach it. */
export function daemonLink(home?: string): DaemonLink {
  const env = home ? { ...process.env, ORCAGRAM_HOME: home } : process.env
  return linkFor(LocalApiClient.forPaths(resolvePaths({ env })))
}

export function linkFor(client: LocalApiClient): DaemonLink {
  return {
    async commands(bridgeId: string, waitSec: number, signal: AbortSignal): Promise<BridgeCommand[]> {
      const query = new URLSearchParams({ bridgeId, wait: String(waitSec) })
      const r = await client.request<{ commands: BridgeCommand[] }>(
        'GET',
        `/v1/bridge/commands?${query}`,
        undefined,
        { timeoutMs: (waitSec + 15) * 1000, signal },
      )
      return r.commands
    },
    async complete(id: string, result: BridgeCommandResult): Promise<void> {
      await client.request('POST', `/v1/bridge/commands/${encodeURIComponent(id)}`, result, {
        timeoutMs: 10_000,
      })
    },
    async pushEvents(bridgeId: string, capabilities: string[], events: HostEvent[]): Promise<void> {
      await client.request(
        'POST',
        '/v1/host/events',
        { bridgeId, capabilities, events },
        { timeoutMs: 10_000 },
      )
    },
  }
}
