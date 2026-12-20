// Entry of the Orcagram plugin worker. Orca runs it in its plugin host (Node) for as long as the
// plugin is enabled: the status bar item keeps the worker alive, so the bridge stays connected.
import { type AgentStatusEvent, type LinkState, OrcagramBridge } from './bridge.js'
import { daemonLink } from './daemon-link.js'
import { orcagramHome } from './home.js'

type Disposable = { dispose(): void }

/**
 * The part of Orca's worker API (`orca/worker`) this plugin uses. Orca ships the
 * full typings only into a plugin folder (`orca plugin types`), so they are not a build input.
 */
export interface WorkerApi {
  /** The host API version of the running Orca. */
  api: { major: number; minor: number }
  host: {
    has(method: string): boolean
    call(
      method: 'agent.resume',
      params: { workspaceId: string; agent: string; sessionId: string },
    ): Promise<{ terminalId: string; started: boolean }>
    call(
      method: 'agents.list',
      params: { workspaceId: string },
    ): Promise<{ agents: Array<{ agent: string | null; sessionId?: string | null }> }>
    call(
      method: 'statusBar.update',
      params: { id: string; text?: string; tone?: 'neutral' | 'success' | 'warning'; tooltip?: string },
    ): Promise<unknown>
  }
  events: {
    on(event: 'agent.status.changed', handler: (payload: AgentStatusEvent) => unknown): Disposable
    on(
      event: 'workspace.created' | 'workspace.removed',
      handler: (payload: { workspaceId: string; path: string }) => unknown,
    ): Disposable
  }
  commands: { register(id: string, handler: () => unknown): Disposable }
  log(message: string): void
}

const STATUS_ITEM = 'orcagram'

const TONE: Record<LinkState, 'neutral' | 'success' | 'warning'> = {
  connecting: 'neutral',
  connected: 'success',
  offline: 'warning',
}

let bridge: OrcagramBridge | null = null

export default function activate(orca: WorkerApi): void {
  let detail = 'starting'
  bridge = new OrcagramBridge({
    daemon: daemonLink(orcagramHome(import.meta.url)),
    host: {
      // Resuming needs `agent.resume` (1.8) and `agents.list` by workspace (1.10) to learn whose
      // conversation a status event reports.
      canResume: () => (orca.api.major > 1 || orca.api.minor >= 10) && orca.host.has('agent.resume'),
      // Orca validates the agent id and refuses agents it cannot resume.
      resume: (params) => orca.host.call('agent.resume', params),
      agentOf: async (workspaceId, sessionId) => {
        const { agents } = await orca.host.call('agents.list', { workspaceId })
        return agents.find((a) => a.sessionId === sessionId)?.agent ?? null
      },
    },
    log: (message) => orca.log(message),
    onState: (state, text) => {
      detail = text
      orca.host
        .call('statusBar.update', {
          id: STATUS_ITEM,
          text: state === 'connected' ? 'Orcagram' : 'Orcagram · offline',
          tone: TONE[state],
          tooltip: text,
        })
        .catch((e: unknown) => orca.log(`status bar update failed: ${String(e)}`))
    },
  })

  orca.events.on('agent.status.changed', (event) => bridge?.onAgentStatus(event))
  orca.events.on('workspace.created', (event) =>
    bridge?.onWorkspace('workspace.created', event.workspaceId, event.path),
  )
  orca.events.on('workspace.removed', (event) =>
    bridge?.onWorkspace('workspace.removed', event.workspaceId, event.path),
  )
  orca.commands.register('orcagram.status', () => `Orcagram: ${detail}`)

  void bridge.start()
}

export async function deactivate(): Promise<void> {
  await bridge?.stop()
  bridge = null
}
