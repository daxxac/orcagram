import { describe, expect, it } from 'vitest'
import { createHarness, twoProjects } from './harness.js'

describe('session refreshes', () => {
  it('never saves an older listing over a newer one', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const release = h.host.holdNextList()
    const slow = h.engine.sessions.refresh() // reads the agent live, answers late
    h.host.endSession(claude.sessionId)
    const fresh = h.engine.sessions.refresh() // asked after the agent ended
    await new Promise((resolve) => setTimeout(resolve, 10))
    release()
    await Promise.all([slow, fresh])
    expect(h.store.getSession(claude.sessionId)?.live).toBe(false)
  })

  it('serves concurrent callers with one listing and reports its changes once', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    let listings = 0
    const list = h.host.listSessions.bind(h.host)
    h.host.listSessions = () => {
      listings++
      return list()
    }
    h.host.endSession(claude.sessionId)
    const reported: string[] = []
    const observe = h.engine.relay.observe.bind(h.engine.relay)
    h.engine.relay.observe = (batch) => {
      reported.push(...batch.gone.map((s) => s.sessionId))
      return observe(batch)
    }
    const first = h.engine.sessions.refresh()
    await Promise.all([first, h.engine.sessions.refresh(), h.engine.sessions.refresh()])
    // The running one, and one more for the calls made while it ran.
    expect(listings).toBe(2)
    expect(reported).toEqual([claude.sessionId])
  })
})
