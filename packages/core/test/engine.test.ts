import { describe, expect, it } from 'vitest'
import type { HostProject } from '../src/ports/agent-host.js'
import { createHarness } from './harness.js'

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open }
}

describe('engine lifecycle', () => {
  it('goes no further with a start that is stopped while it waits on Telegram', async () => {
    const h = createHarness()
    h.host.addProject('github:acme/shop', 'shop')
    h.host.addProject('github:acme/blog', 'blog')
    const telegram = gate()
    const probe = h.messenger.probe.bind(h.messenger)
    h.messenger.probe = async () => {
      await telegram.wait
      return probe()
    }
    let orcaCalls = 0
    const listProjects = h.host.listProjects.bind(h.host)
    h.host.listProjects = () => {
      orcaCalls++
      return listProjects()
    }
    const listSessions = h.host.listSessions.bind(h.host)
    h.host.listSessions = () => {
      orcaCalls++
      return listSessions()
    }

    const starting = h.engine.start()
    await h.engine.stop()
    telegram.open()
    await starting
    expect(orcaCalls).toBe(0)
    expect(h.messenger.threads.size).toBe(0)
  })

  it('creates no topic once stopped while Orca lists the projects', async () => {
    const h = createHarness()
    h.host.addProject('github:acme/shop', 'shop')
    h.host.addProject('github:acme/blog', 'blog')
    const orca = gate()
    const listProjects = h.host.listProjects.bind(h.host)
    let listing!: () => void
    const listed = new Promise<void>((resolve) => {
      listing = resolve
    })
    h.host.listProjects = async (): Promise<HostProject[]> => {
      listing()
      await orca.wait
      return listProjects()
    }

    const starting = h.engine.start()
    await listed
    await h.engine.stop()
    orca.open()
    await starting
    expect(h.messenger.threads.size).toBe(0)
  })
})
