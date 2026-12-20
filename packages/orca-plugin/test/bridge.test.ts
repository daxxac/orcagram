import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BridgeCommand, BridgeCommandResult, HostEvent } from '@orcagram/shared'
import { describe, expect, it } from 'vitest'
import { type AgentStatusEvent, BRIDGE_ID, type DaemonLink, OrcagramBridge } from '../src/bridge.js'
import { HOME_FILE, orcagramHome } from '../src/home.js'

/** A daemon that hands out queued commands and records what the worker sends back. */
class FakeDaemon implements DaemonLink {
  queue: BridgeCommand[] = []
  completed: Array<{ id: string; result: BridgeCommandResult }> = []
  pushed: HostEvent[][] = []
  down = false
  polls = 0
  private wake: (() => void) | null = null

  send(command: BridgeCommand): void {
    this.queue.push(command)
    this.wake?.()
  }

  async commands(bridgeId: string, _waitSec: number, signal: AbortSignal): Promise<BridgeCommand[]> {
    expect(bridgeId).toBe(BRIDGE_ID)
    this.polls++
    if (this.down) throw new Error('connect ENOENT orcagram.sock')
    if (this.queue.length === 0)
      await new Promise<void>((resolve) => {
        this.wake = resolve
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    return this.queue.splice(0)
  }

  async complete(id: string, result: BridgeCommandResult): Promise<void> {
    this.completed.push({ id, result })
  }

  async pushEvents(_bridgeId: string, _caps: string[], events: HostEvent[]): Promise<void> {
    if (this.down) throw new Error('connect ENOENT orcagram.sock')
    this.pushed.push(events)
  }
}

const status = (over: Partial<AgentStatusEvent> = {}): AgentStatusEvent => ({
  workspaceId: 'internal-ws',
  workspaceListId: 'ws-1',
  paneKey: 'tab:leaf',
  terminalId: 'term-1',
  state: 'done',
  receivedAt: 1,
  sessionId: 'conv-1',
  ...over,
})

const resumeCommand = (over: Partial<Extract<BridgeCommand, { kind: 'agent.resume' }>> = {}) =>
  ({
    id: 'cmd-1',
    kind: 'agent.resume',
    workspaceId: 'ws-1',
    agent: 'claude',
    sessionId: 'conv-1',
    ...over,
  }) as const

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 2))
  expect(check()).toBe(true)
}

function setup(
  options: {
    canResume?: boolean
    resumeFails?: string
    agents?: Record<string, string>
    listFails?: boolean
  } = {},
) {
  const daemon = new FakeDaemon()
  const resumed: Array<{ workspaceId: string; agent: string; sessionId: string }> = []
  const listed: string[] = []
  const states: string[] = []
  const logs: string[] = []
  const bridge = new OrcagramBridge({
    daemon,
    host: {
      canResume: () => options.canResume ?? true,
      resume: async (params) => {
        if (options.resumeFails) throw new Error(options.resumeFails)
        resumed.push(params)
        return { terminalId: 'term-new', started: true }
      },
      agentOf: async (workspaceId, sessionId) => {
        listed.push(workspaceId)
        if (options.listFails) throw new Error('not_permitted')
        return (options.agents ?? { 'conv-1': 'claude' })[sessionId] ?? null
      },
    },
    log: (m) => logs.push(m),
    onState: (state) => states.push(state),
    backoffMs: 1,
    maxBackoffMs: 4,
  })
  return { daemon, resumed, listed, states, logs, bridge }
}

describe('OrcagramBridge', () => {
  it('runs agent.resume with exactly the ids the daemon sends', async () => {
    const { daemon, resumed, bridge } = setup()
    void bridge.start()
    daemon.send(resumeCommand())
    await until(() => daemon.completed.length === 1)
    expect(resumed).toEqual([{ workspaceId: 'ws-1', agent: 'claude', sessionId: 'conv-1' }])
    expect(daemon.completed[0]).toEqual({
      id: 'cmd-1',
      result: { ok: true, result: { terminalId: 'term-new', started: true } },
    })
    await bridge.stop()
  })

  it('tells the daemon which agent runs a reported conversation, in the host API workspace', async () => {
    const { daemon, listed, bridge } = setup({ agents: { 'conv-1': 'codex' } })
    void bridge.start()
    await bridge.onAgentStatus(status())
    await until(() => daemon.pushed.flat().length === 1)
    expect(listed).toEqual(['ws-1'])
    expect(daemon.pushed.flat()[0]).toEqual({
      type: 'agent.status.changed',
      paneKey: 'tab:leaf',
      terminalId: 'term-1',
      workspaceId: 'ws-1',
      sessionId: 'conv-1',
      agent: 'codex',
      state: 'done',
      receivedAt: 1,
    })
    await bridge.stop()
  })

  it('still forwards the status when Orca cannot say which agent it is', async () => {
    const { daemon, logs, bridge } = setup({ listFails: true })
    void bridge.start()
    await bridge.onAgentStatus(status())
    await bridge.onAgentStatus(status({ sessionId: undefined, workspaceListId: undefined }))
    await until(() => daemon.pushed.flat().length === 2)
    expect(daemon.pushed.flat().map((e) => (e.type === 'agent.status.changed' ? e.agent : null))).toEqual([
      undefined,
      undefined,
    ])
    expect(logs.some((l) => /agents\.list failed/.test(l))).toBe(true)
    await bridge.stop()
  })

  it('does not ask an Orca that cannot resume which agent runs a conversation', async () => {
    const { daemon, listed, bridge } = setup({ canResume: false })
    void bridge.start()
    await bridge.onAgentStatus(status())
    await until(() => daemon.pushed.flat().length === 1)
    expect(listed).toEqual([])
    await bridge.stop()
  })

  it('reports an Orca too old for agent.resume and a failing resume as errors', async () => {
    const old = setup({ canResume: false })
    void old.bridge.start()
    old.daemon.send(resumeCommand())
    await until(() => old.daemon.completed.length === 1)
    expect(old.daemon.completed[0]!.result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/1\.10/),
    })
    await old.bridge.stop()

    const failing = setup({ resumeFails: 'session not found' })
    void failing.bridge.start()
    failing.daemon.send(resumeCommand())
    await until(() => failing.daemon.completed.length === 1)
    expect(failing.daemon.completed[0]!.result).toEqual({ ok: false, error: 'session not found' })
    await failing.bridge.stop()
  })

  it('keeps events while the daemon is down and sends them once it answers, without retrying each event', async () => {
    const { daemon, bridge, states } = setup()
    daemon.down = true
    void bridge.start()
    await until(() => states.includes('offline'))
    let attempts = 0
    const push = daemon.pushEvents.bind(daemon)
    daemon.pushEvents = async (...args) => {
      attempts++
      return push(...args)
    }
    await bridge.onAgentStatus(status({ state: 'working' }))
    bridge.onWorkspace('workspace.created', 'ws-2', '/p/ws-2')
    expect(attempts).toBe(0)
    expect(daemon.pushed).toEqual([])

    daemon.down = false
    daemon.send(resumeCommand({ id: 'wake' }))
    await until(() => daemon.pushed.flat().length === 2)
    expect(daemon.pushed.flat().map((e) => e.type)).toEqual(['agent.status.changed', 'workspace.created'])
    expect(states).toEqual(['connecting', 'offline', 'connected'])
    await bridge.stop()
  })

  it('stops promptly while a long poll is open', async () => {
    const { daemon, bridge } = setup()
    const run = bridge.start()
    await until(() => daemon.polls === 1)
    await bridge.stop()
    await run
  })
})

describe('orcagramHome', () => {
  it('reads the data folder the installer recorded next to the worker', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-plugin-home-'))
    try {
      const worker = pathToFileURL(path.join(dir, 'worker.mjs')).href
      expect(orcagramHome(worker)).toBeUndefined()
      fs.writeFileSync(path.join(dir, HOME_FILE), JSON.stringify({ home: '/data/orcagram' }))
      expect(orcagramHome(worker)).toBe('/data/orcagram')
      fs.writeFileSync(path.join(dir, HOME_FILE), JSON.stringify({ home: 'relative' }))
      expect(orcagramHome(worker)).toBeUndefined()
      fs.writeFileSync(path.join(dir, HOME_FILE), '{broken')
      expect(() => orcagramHome(worker)).toThrow(/Unreadable/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
