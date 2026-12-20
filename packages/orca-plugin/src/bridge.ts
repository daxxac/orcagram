import type { BridgeCommand, BridgeCommandResult, HostEvent } from '@orcagram/shared'
import { errorMessage } from '@orcagram/shared'

/**
 * The Orca side of Orcagram's plugin bridge. The Orca CLI cannot resume an agent session, and it
 * reports agent status only when polled; a plugin worker can do both. This worker:
 *
 * - forwards `agent.status.changed` and workspace events to the daemon (`POST /v1/host/events`),
 *   so Orcagram reacts at once instead of on its next poll;
 *   Status events carry the agent's own conversation id, the id `agent.resume` takes; the worker
 *   adds which agent it is (`agents.list`), so the daemon can tie the conversation to its session;
 * - long-polls the daemon for commands (`GET /v1/bridge/commands`) and runs them with the plugin
 *   host API, answering each with `POST /v1/bridge/commands/:id`.
 */

/** What the worker needs from the daemon's local API. */
export interface DaemonLink {
  commands(bridgeId: string, waitSec: number, signal: AbortSignal): Promise<BridgeCommand[]>
  complete(id: string, result: BridgeCommandResult): Promise<void>
  pushEvents(bridgeId: string, capabilities: string[], events: HostEvent[]): Promise<void>
}

/** The plugin host calls the worker makes. */
export interface AgentHostApi {
  /** Whether this Orca can resume conversations from a plugin (host API 1.10+). */
  canResume(): boolean
  resume(params: { workspaceId: string; agent: string; sessionId: string }): Promise<{
    terminalId: string
    started: boolean
  }>
  /** Which agent runs a conversation, from the workspace's agents (`agents.list`); null if not listed. */
  agentOf(workspaceId: string, sessionId: string): Promise<string | null>
}

export type LinkState = 'connecting' | 'connected' | 'offline'

export interface BridgeOptions {
  daemon: DaemonLink
  host: AgentHostApi
  log(message: string): void
  onState?(state: LinkState, detail: string): void
  now?: () => number
  /** Seconds one long poll may wait for a command. */
  pollWaitSec?: number
  /** Delay before reconnecting after a failed poll; doubles up to `maxBackoffMs`. */
  backoffMs?: number
  maxBackoffMs?: number
}

export const BRIDGE_ID = 'orca-plugin'
/** What this worker can run for the daemon; the daemon shows it in `orcagram doctor`. */
export const BRIDGE_CAPABILITIES = ['agent.resume', 'events.push']

/** Orca's `agent.status.changed` payload (worker event). */
export interface AgentStatusEvent {
  workspaceId: string | null
  /** The id `workspace.list` and the host methods use (host API 1.7+). */
  workspaceListId?: string
  paneKey: string
  terminalId?: string
  state: 'working' | 'blocked' | 'waiting' | 'done'
  receivedAt: number
  sessionId?: string
}

export class OrcagramBridge {
  private readonly now: () => number
  private readonly pollWaitSec: number
  private readonly backoffMs: number
  private readonly maxBackoffMs: number
  private readonly abort = new AbortController()
  private outbox: HostEvent[] = []
  private flushing: Promise<void> | null = null
  private loop: Promise<void> | null = null
  private state: LinkState | null = null

  constructor(private readonly options: BridgeOptions) {
    this.now = options.now ?? Date.now
    this.pollWaitSec = options.pollWaitSec ?? 50
    this.backoffMs = options.backoffMs ?? 1000
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000
  }

  /** Starts the command loop; resolves when `stop()` ends it. */
  start(): Promise<void> {
    this.loop ??= this.run()
    return this.loop
  }

  async stop(): Promise<void> {
    this.abort.abort()
    await Promise.allSettled([this.loop, this.flushing])
  }

  get linkState(): LinkState | null {
    return this.state
  }

  /** Forwards the event to the daemon, with the agent that runs the reported conversation. */
  async onAgentStatus(event: AgentStatusEvent): Promise<void> {
    const workspaceId = event.workspaceListId ?? null
    let agent: string | null = null
    // Only an Orca that can resume needs to know the agent, and only it can list by workspace.
    if (event.sessionId && workspaceId && this.options.host.canResume())
      try {
        agent = await this.options.host.agentOf(workspaceId, event.sessionId)
      } catch (e) {
        // The status still matters; only resuming this conversation needs to know its agent.
        this.options.log(`agents.list failed: ${errorMessage(e)}`)
      }
    this.enqueue({
      type: 'agent.status.changed',
      paneKey: event.paneKey,
      terminalId: event.terminalId,
      workspaceId,
      sessionId: event.sessionId,
      agent: agent ?? undefined,
      state: event.state,
      receivedAt: event.receivedAt,
    })
  }

  onWorkspace(type: 'workspace.created' | 'workspace.removed', workspaceId: string, path: string): void {
    this.enqueue({ type, workspaceId, path })
  }

  /** Runs one command from the daemon and returns what to answer. */
  async execute(command: BridgeCommand): Promise<BridgeCommandResult> {
    switch (command.kind) {
      case 'agent.resume':
        return this.resume(command)
    }
  }

  private async resume(
    command: Extract<BridgeCommand, { kind: 'agent.resume' }>,
  ): Promise<BridgeCommandResult> {
    if (!this.options.host.canResume())
      return {
        ok: false,
        error: 'This Orca is too old to resume sessions from a plugin (host API 1.10 needed): update Orca',
      }
    try {
      const r = await this.options.host.resume({
        workspaceId: command.workspaceId,
        agent: command.agent,
        sessionId: command.sessionId,
      })
      return { ok: true, result: { terminalId: r.terminalId, started: r.started } }
    } catch (e) {
      return { ok: false, error: errorMessage(e) }
    }
  }

  private async run(): Promise<void> {
    const signal = this.abort.signal
    let delay = this.backoffMs
    this.setState('connecting', 'connecting to Orcagram')
    while (!signal.aborted) {
      try {
        const commands = await this.options.daemon.commands(BRIDGE_ID, this.pollWaitSec, signal)
        this.setState('connected', 'connected to Orcagram')
        delay = this.backoffMs
        for (const command of commands) {
          const result = await this.execute(command)
          await this.options.daemon.complete(command.id, result)
        }
        // Events queued while the daemon was away go out once it answers again.
        if (this.outbox.length > 0) this.flush()
      } catch (e) {
        if (signal.aborted) break
        this.setState('offline', `Orcagram is not reachable: ${errorMessage(e)}`)
        await sleep(delay, signal)
        delay = Math.min(delay * 2, this.maxBackoffMs)
      }
    }
  }

  private setState(state: LinkState, detail: string): void {
    if (state === this.state) return
    this.state = state
    this.options.log(detail)
    this.options.onState?.(state, detail)
  }

  private enqueue(event: HostEvent): void {
    this.outbox.push(event)
    // Keep the newest events when the daemon has been away for long: the daemon re-reads
    // everything from Orca on its next poll anyway, so old status changes add nothing.
    if (this.outbox.length > 500) this.outbox.splice(0, this.outbox.length - 500)
    // While the daemon is away the command loop flushes once it answers again, not every event.
    if (this.state !== 'offline') this.flush()
  }

  /** Sends queued events; one request at a time, and whatever arrives meanwhile goes in the next. */
  private flush(): void {
    if (this.flushing || this.abort.signal.aborted) return
    this.flushing = (async () => {
      while (this.outbox.length > 0 && !this.abort.signal.aborted) {
        const batch = this.outbox.splice(0, this.outbox.length)
        try {
          await this.options.daemon.pushEvents(BRIDGE_ID, BRIDGE_CAPABILITIES, batch)
        } catch (e) {
          // The daemon is down: put the batch back; the command loop retries once it answers.
          this.outbox.unshift(...batch)
          this.setState('offline', `Orcagram is not reachable: ${errorMessage(e)}`)
          return
        }
      }
    })().finally(() => {
      this.flushing = null
      // An event queued after the loop's last check but before this point would wait otherwise.
      if (this.outbox.length > 0 && this.state !== 'offline') this.flush()
    })
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}
