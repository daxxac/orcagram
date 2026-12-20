import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../src/memory-store.js'
import { callerOf, createHarness, twoProjects } from './harness.js'
import { storeRetentionContract } from './store-contract.js'

describe('MemoryStore retention', () => {
  storeRetentionContract(() => new MemoryStore())
})

describe('housekeeping', () => {
  const DAY = 24 * 3600 * 1000

  it('drops finished history past the retention period and keeps what is still in use', async () => {
    const h = createHarness({ history: { retentionDays: 30 } })
    const { claude, codex2 } = await twoProjects(h)
    const blog = h.threadOf('github:acme/blog')
    const done = await h.engine.notify({ type: 'info', message: 'old news', caller: callerOf(claude) })
    const open = await h.engine.ask({ question: 'Still deciding?', caller: callerOf(claude) })
    const msg = h.messenger.userMessage({ threadId: blog, text: 'old message' })
    await h.send(msg)
    const delivered = h.store.listDeliveries({ status: ['delivered'] })[0]!
    h.host.endSession(claude.sessionId)
    await h.engine.tick()
    h.store.setState('voiceEdit:1', 'gone-draft')
    h.store.setState(`answerDelivery:${open.questionId}`, delivered.id)
    expect(h.store.getState(`relay:last:${claude.sessionId}`)).toBeNull()
    h.store.setState(`relay:last:${claude.sessionId}`, 'turn')
    h.store.setState(`relay:last:${codex2.sessionId}`, 'turn')

    h.clock.advance(31 * DAY)
    await h.engine.housekeeping()

    expect(h.store.getNotification(done.notificationId)).toBeNull()
    expect(h.store.getBinding(done.messageIds[0]!)).toBeNull()
    expect(h.store.getNotification(open.questionId)?.status).toBe('open')
    expect(h.store.getBinding(open.messageIds[0]!)).not.toBeNull()
    expect(h.store.getDelivery(delivered.id)).toBeNull()
    expect(h.store.getBinding(msg.messageId)).toBeNull()
    expect(h.store.getSession(claude.sessionId)).toBeNull()
    expect(h.store.getSession(codex2.sessionId)?.live).toBe(true)
    expect(h.store.getState('voiceEdit:1')).toBeNull()
    expect(h.store.getState(`answerDelivery:${open.questionId}`)).toBeNull()
    expect(h.store.getState(`relay:last:${claude.sessionId}`)).toBeNull()
    expect(h.store.getState(`relay:last:${codex2.sessionId}`)).toBe('turn')
  })

  it('keeps recent history', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const done = await h.engine.notify({ type: 'info', message: 'news', caller: callerOf(claude) })
    h.clock.advance(29 * DAY)
    await h.engine.housekeeping()
    expect(h.store.getNotification(done.notificationId)).not.toBeNull()
  })
})
