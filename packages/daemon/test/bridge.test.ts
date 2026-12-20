import { describe, expect, it } from 'vitest'
import { BridgeQueue } from '../src/bridge.js'

const resumeInput = { workspaceId: 'w', agent: 'claude', sessionId: 's' }

function connectedQueue(): BridgeQueue {
  const queue = new BridgeQueue()
  queue.touch('orca-plugin')
  return queue
}

describe('BridgeQueue', () => {
  it('offers a command again when the response carrying it was not delivered', async () => {
    const queue = connectedQueue()
    const resumed = queue.resume(resumeInput)

    const first = await queue.next(0)
    expect(first.commands).toHaveLength(1)
    // While that response is being written, a concurrent poll does not get the command too.
    expect((await queue.next(0)).commands).toEqual([])
    first.settle(false) // the connection dropped before the response was written

    const second = await queue.next(0)
    expect(second.commands.map((c) => c.id)).toEqual(first.commands.map((c) => c.id))
    second.settle(true)
    expect((await queue.next(0)).commands).toEqual([])

    expect(queue.complete(second.commands[0]!.id, { ok: true, result: { started: true } })).toBe(true)
    await expect(resumed).resolves.toEqual({ terminalId: null, started: true })
  })

  it('wakes a waiting poll when an undelivered command is queued again', async () => {
    const queue = connectedQueue()
    const resumed = queue.resume(resumeInput)
    const first = await queue.next(0)
    const waiting = queue.next(30)
    first.settle(false)
    expect((await waiting).commands.map((c) => c.id)).toEqual(first.commands.map((c) => c.id))
    queue.close()
    await expect(resumed).rejects.toThrow(/shutting down/)
  })

  it('never offers a delivered command again, and ignores results for unknown ids', async () => {
    const queue = connectedQueue()
    const resumed = queue.resume(resumeInput)
    const handout = await queue.next(0)
    handout.settle(true)
    handout.settle(false) // a late report changes nothing
    expect((await queue.next(0)).commands).toEqual([])
    expect(queue.complete('no-such-command', { ok: true })).toBe(false)
    queue.close()
    await expect(resumed).rejects.toThrow(/shutting down/)
  })

  it('counts the plugin as connected while its long poll is open, however long it waits', async () => {
    let now = 1_000_000
    const queue = new BridgeQueue(() => now)
    expect(queue.connected()).toBe(false)
    const poll = queue.next(50)
    now += 45_000 // well past the grace period, but the poll is still open
    expect(queue.connected()).toBe(true)
    queue.close()
    await poll
    now += 10_000 // between two polls
    expect(queue.connected()).toBe(true)
    now += 10_000
    expect(queue.connected()).toBe(false)
  })
})
