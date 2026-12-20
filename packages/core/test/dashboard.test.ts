import { describe, expect, it } from 'vitest'
import { createHarness, twoProjects } from './harness.js'

describe('dashboard', () => {
  it('posts and pins the board once when redraws pile up', async () => {
    const h = createHarness({ dashboard: { enabled: true } })
    await twoProjects(h)
    await Promise.all([
      h.engine.dashboard.update(true),
      h.engine.dashboard.update(true),
      h.engine.dashboard.update(true),
    ])
    h.engine.dashboard.stop()
    const boards = h.messenger.sent(null).filter((m) => m.markdown.includes('Orcagram'))
    expect(boards).toHaveLength(1)
    // One draw in flight and one queued behind it: the queued one edits the board once.
    expect(boards[0]).toMatchObject({ pinned: true, edits: 1 })
  })
})
