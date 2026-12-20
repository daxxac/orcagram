import { describe, expect, it, vi } from 'vitest'
import { callerOf, createHarness, twoProjects } from './harness.js'

/** A queued delivery to `sessionId`, as a reply routed to that agent leaves it. */
function queue(h: ReturnType<typeof createHarness>, sessionId: string, text: string) {
  const session = h.store.getSession(sessionId)!
  const draft = h.engine.delivery.createDraft({
    origin: 'message',
    text,
    threadId: null,
    sourceMessageId: null,
    projectId: session.projectId,
  })
  return h.engine.delivery.target(draft.id, session)!
}

describe('delivery races: nothing is typed once the user changed their mind', () => {
  it('types nothing when the message is cancelled while the session is being verified', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const d = queue(h, claude.sessionId, 'deploy now')
    const release = h.host.holdVerify()
    const flushing = h.engine.delivery.flush()
    await vi.waitFor(() => expect(h.host.verifying).toBe(1))

    expect(h.engine.delivery.cancel(d.id)?.status).toBe('cancelled')
    release()
    await flushing

    expect(h.host.delivered).toEqual([])
    expect(h.store.getDelivery(d.id)?.status).toBe('cancelled')
  })

  it('does not type into the old agent when the message was redirected meanwhile', async () => {
    const h = createHarness()
    const { claude, codex1 } = await twoProjects(h)
    const d = queue(h, claude.sessionId, 'run the tests')
    const release = h.host.holdVerify()
    const flushing = h.engine.delivery.flush()
    await vi.waitFor(() => expect(h.host.verifying).toBe(1))

    h.engine.delivery.target(d.id, h.store.getSession(codex1.sessionId)!)
    release()
    await flushing
    expect(h.host.delivered.filter((x) => x.sessionId === claude.sessionId)).toEqual([])

    await h.engine.delivery.flush()
    expect(h.host.delivered.map((x) => [x.sessionId, x.text])).toEqual([[codex1.sessionId, 'run the tests']])
  })

  it('cannot cancel or redirect a message that is being typed', async () => {
    const h = createHarness()
    const { claude, codex1 } = await twoProjects(h)
    const d = queue(h, claude.sessionId, 'hello')
    await h.engine.delivery.flush()
    expect(h.store.getDelivery(d.id)?.status).toBe('delivered')
    expect(h.engine.delivery.cancel(d.id)).toBeNull()
    expect(h.engine.delivery.target(d.id, h.store.getSession(codex1.sessionId)!)).toBeNull()
  })

  it('never hands an answer to both get_reply and the terminal', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const asked = await h.engine.ask({ question: 'Which DB?', caller: callerOf(claude) })
    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'SQLite',
        replyTo: asked.messageIds[0],
      }),
    )
    h.clock.advance(20_000) // past the pickup grace: the terminal path starts
    const release = h.host.holdVerify()
    const flushing = h.engine.delivery.flush()
    await vi.waitFor(() => expect(h.host.verifying).toBe(1))

    // The agent polls get_reply while its terminal delivery is being verified.
    const returned = await h.engine.questions.wait(asked.questionId, 0)
    expect(returned.answerConsumedVia).toBe('returned')
    release()
    await flushing

    expect(h.host.delivered).toEqual([])
    expect(h.store.getNotification(asked.questionId)?.answerConsumedVia).toBe('returned')
  })

  it('gives the answer back to get_reply when typing it failed', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const asked = await h.engine.ask({ question: 'Which DB?', caller: callerOf(claude) })
    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'Postgres',
        replyTo: asked.messageIds[0],
      }),
    )
    h.clock.advance(20_000)
    h.host.failDeliveries = true
    await h.engine.delivery.flush()
    expect(h.host.delivered).toEqual([])

    const later = h.engine.questions.result(await h.engine.questions.wait(asked.questionId, 0))
    expect(later).toMatchObject({ status: 'answered', answer: { text: 'Postgres' } })
    expect(h.store.getNotification(asked.questionId)?.answerConsumedVia).toBe('returned')
  })
})
