import type { PluginBridge } from '@orcagram/orca-adapter'
import { type BridgeCommand, type BridgeCommandResult, newId, OrcagramError } from '@orcagram/shared'

/**
 * The plugin worker counts as connected while one of its long polls is open, and for this long
 * after one ended: the gap until its next poll (or a reconnect after a daemon restart).
 */
const CONNECTED_GRACE_MS = 15_000
const COMMAND_TIMEOUT_MS = 60_000

interface Pending {
  command: BridgeCommand
  /**
   * `queued`: waiting for a poll. `offered`: in a poll response that is being written.
   * `delivered`: the response carrying it reached the worker; it is not offered again.
   */
  state: 'queued' | 'offered' | 'delivered'
  resolve(result: BridgeCommandResult): void
  reject(err: Error): void
  timer: NodeJS.Timeout
}

/** The commands of one poll. `settle` reports whether the response carrying them was delivered. */
export interface BridgeHandout {
  commands: BridgeCommand[]
  /** `false` (the connection dropped before the response was written) queues them again. */
  settle(delivered: boolean): void
}

/**
 * Commands for the Orca plugin worker, fetched by long polling (`GET /v1/bridge/commands`) and
 * answered with `POST /v1/bridge/commands/:id`. The worker also pushes host events; either call
 * keeps the bridge marked as connected.
 *
 * A command counts as handed out only once the poll response carrying it was written to the
 * worker's connection; if that write does not happen, the next poll gets the command again. It is
 * never offered twice after a delivery, because running `agent.resume` twice would start two agents.
 */
export class BridgeQueue implements PluginBridge {
  private lastSeenAt = 0
  /** Long polls being held open right now. */
  private openPolls = 0
  private bridgeId: string | null = null
  private capabilities: string[] = []
  private readonly pending = new Map<string, Pending>()
  private readonly listeners = new Set<() => void>()

  constructor(private readonly now: () => number = Date.now) {}

  touch(bridgeId: string, capabilities?: string[]): void {
    this.lastSeenAt = this.now()
    this.bridgeId = bridgeId
    if (capabilities) this.capabilities = capabilities
  }

  connected(): boolean {
    return this.openPolls > 0 || this.now() - this.lastSeenAt < CONNECTED_GRACE_MS
  }

  info(): { connected: boolean; bridgeId: string | null; capabilities: string[]; lastSeenAt: number | null } {
    return {
      connected: this.connected(),
      bridgeId: this.bridgeId,
      capabilities: this.capabilities,
      lastSeenAt: this.lastSeenAt || null,
    }
  }

  private enqueue(command: BridgeCommand): Promise<BridgeCommandResult> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(command.id)
        reject(new OrcagramError('timeout', 'The Orca plugin did not run the command in time'))
      }, COMMAND_TIMEOUT_MS)
      this.pending.set(command.id, { command, state: 'queued', resolve, reject, timer })
      this.wake()
    })
  }

  async resume(input: {
    workspaceId: string
    agent: string
    sessionId: string
  }): Promise<{ terminalId: string | null; started: boolean }> {
    if (!this.connected()) throw new OrcagramError('unsupported', 'The Orca plugin is not connected')
    const result = await this.enqueue({ id: newId(), kind: 'agent.resume', ...input })
    if (!result.ok)
      throw new OrcagramError('internal', result.error ?? 'The Orca plugin could not resume the session')
    const terminalId = typeof result.result?.terminalId === 'string' ? result.result.terminalId : null
    return { terminalId, started: result.result?.started === true }
  }

  private wake(): void {
    for (const wake of [...this.listeners]) wake()
  }

  /** Offers the queued commands to one poll. */
  private take(): BridgeHandout {
    const offered: Pending[] = []
    for (const p of this.pending.values())
      if (p.state === 'queued') {
        p.state = 'offered'
        offered.push(p)
      }
    let settled = false
    return {
      commands: offered.map((p) => p.command),
      settle: (delivered) => {
        if (settled) return
        settled = true
        let requeued = false
        for (const p of offered) {
          // A command answered or expired meanwhile is no longer pending: nothing to do for it.
          if (this.pending.get(p.command.id) !== p || p.state !== 'offered') continue
          p.state = delivered ? 'delivered' : 'queued'
          requeued ||= !delivered
        }
        if (requeued) this.wake()
      },
    }
  }

  /**
   * Commands not yet handed out; waits up to `waitSec` for one to arrive. The caller settles the
   * handout once it knows whether the response reached the worker.
   */
  async next(waitSec: number, signal?: AbortSignal): Promise<BridgeHandout> {
    const none: BridgeHandout = { commands: [], settle: () => undefined }
    if (signal?.aborted) return none
    const ready = this.take()
    if (ready.commands.length > 0 || waitSec <= 0) return ready
    this.openPolls++
    try {
      await this.wait(waitSec, signal)
    } finally {
      this.openPolls--
      // The grace period after a poll starts when it ends.
      this.lastSeenAt = this.now()
    }
    // A poller that went away gets nothing: its commands stay for the next poll.
    if (signal?.aborted) return none
    return this.take()
  }

  private wait(waitSec: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        this.listeners.delete(done)
        resolve()
      }
      const timer = setTimeout(done, Math.min(waitSec, 60) * 1000)
      this.listeners.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  complete(id: string, result: BridgeCommandResult): boolean {
    const p = this.pending.get(id)
    if (!p) return false
    clearTimeout(p.timer)
    this.pending.delete(id)
    p.resolve(result)
    return true
  }

  close(): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new OrcagramError('internal', 'Orcagram is shutting down'))
    }
    this.pending.clear()
    this.wake()
  }
}
