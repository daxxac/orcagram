import { describe, expect, it, vi } from 'vitest'
import type { HostSession } from '../src/ports/agent-host.js'
import { callerOf, createHarness, type Harness, twoProjects } from './harness.js'

describe('ask_user / get_reply', () => {
  it('returns a button answer to the asking agent', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const asked = await h.engine.ask({
      question: 'Merge the PR?',
      options: [
        { label: 'Merge', value: 'merge' },
        { label: 'Wait', value: 'wait' },
      ],
      caller: callerOf(claude),
    })
    expect(asked.status).toBe('pending')

    const merge = h.messenger.findButton((b) => b.text === 'Merge')
    await h.send(h.messenger.press(merge.message, merge.button))
    // The card keeps the chosen answer as its only button; no extra message.
    expect(merge.message.buttons?.flat().map((b) => b.text)).toEqual(['✅ Merge'])
    expect(h.messenger.sent(merge.message.threadId)).toEqual([merge.message])

    const reply = await h.engine.getReply(asked.questionId, 0)
    expect(reply.status).toBe('answered')
    expect(reply.answer).toMatchObject({ text: 'merge', source: 'button' })
    // Picked up by get_reply → never typed into the terminal as well.
    h.clock.advance(60_000)
    await h.engine.tick()
    expect(h.host.delivered).toHaveLength(0)
  })

  it('wakes a waiting get_reply when the user replies', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const asked = await h.engine.ask({ question: 'Which DB?', caller: callerOf(claude) })
    const waiting = h.engine.getReply(asked.questionId, 30)
    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'Postgres',
        replyTo: asked.messageIds[0],
      }),
    )
    const reply = await waiting
    expect(reply.answer?.text).toBe('Postgres')
    expect(h.host.delivered).toHaveLength(0)
  })

  it('keeps the answer for the terminal when the asking agent stopped waiting', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const caller = new AbortController()
    const pending = h.engine.ask(
      { question: 'Ship it?', caller: callerOf(claude), waitSec: 30 },
      caller.signal,
    )
    await vi.waitFor(() => expect(h.store.listOpenQuestions()).toHaveLength(1))
    caller.abort() // the MCP call was cancelled: nobody will read a returned answer
    const asked = await pending
    expect(asked.status).toBe('pending')

    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'Yes, ship',
        replyTo: asked.messageIds[0],
      }),
    )
    h.clock.advance(20_000)
    await h.engine.tick()
    expect(h.host.delivered.map((d) => d.text)).toEqual(['(Telegram reply to: "Ship it?")\nYes, ship'])
    expect(h.store.getNotification(asked.questionId)?.answerConsumedVia).toBe('terminal')
  })

  it('types an unclaimed answer into the agent once it is idle', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const asked = await h.engine.ask({ question: 'Which DB?', caller: callerOf(claude) })
    h.host.setState(claude.sessionId, 'working')
    await h.engine.tick()
    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'SQLite',
        replyTo: asked.messageIds[0],
      }),
    )
    h.clock.advance(20_000)
    await h.engine.tick()
    expect(h.host.delivered).toHaveLength(0) // still working: answers wait for an idle agent

    h.host.setState(claude.sessionId, 'done')
    await h.engine.tick()
    expect(h.host.delivered).toHaveLength(1)
    expect(h.host.delivered[0]!.text).toBe('(Telegram reply to: "Which DB?")\nSQLite')
    expect(h.store.getNotification(asked.questionId)?.answerConsumedVia).toBe('terminal')
  })

  it('does not hand an answer that was typed into the terminal to a later get_reply', async () => {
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
    h.clock.advance(20_000)
    await h.engine.tick()
    expect(h.host.delivered).toHaveLength(1)

    // The agent got the answer in its terminal; polling afterwards must not give it a second time.
    const later = await h.engine.getReply(asked.questionId, 0)
    expect(later).toMatchObject({ status: 'answered', answer: null })
  })

  it('types an answer into an agent whose session Orca named only after the question', async () => {
    const h = createHarness()
    h.host.addProject('github:acme/shop', 'shop')
    const agent = h.host.addSession({ agentType: 'claude', projectId: 'github:acme/shop' })
    h.host.unreported.add(agent.sessionId) // on its first turn: Orca knows the terminal only
    await h.engine.sync()
    await h.engine.tick()
    const asked = await h.engine.ask({ question: 'Which DB?', caller: callerOf(agent) })
    expect(h.store.getNotification(asked.questionId)?.sessionId).toBeNull()

    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'SQLite',
        replyTo: asked.messageIds[0],
      }),
    )
    h.clock.advance(20_000)
    await h.engine.tick()
    expect(h.host.delivered).toHaveLength(0) // no session to verify and type into yet

    h.host.report(agent.sessionId)
    await h.engine.tick()
    expect(h.host.delivered.map((d) => [d.sessionId, d.text])).toEqual([
      [agent.sessionId, '(Telegram reply to: "Which DB?")\nSQLite'],
    ])
    expect(h.store.getNotification(asked.questionId)).toMatchObject({
      sessionId: agent.sessionId,
      answerConsumedVia: 'terminal',
    })
  })

  describe('an answer waiting for the agent that asked', () => {
    /**
     * An agent on its first turn (Orca knows only its terminal) asks, and the user answers.
     * `before` runs first, while Orcagram looks at the sessions for the first time.
     */
    async function answeredUnknown(before?: (h: Harness, agent: HostSession) => void) {
      const h = createHarness()
      h.host.addProject('github:acme/shop', 'shop')
      const agent = h.host.addSession({ agentType: 'claude', projectId: 'github:acme/shop' })
      h.host.unreported.add(agent.sessionId)
      before?.(h, agent)
      await h.engine.sync()
      await h.engine.tick()
      h.clock.advance(60_000)
      const asked = await h.engine.ask({ question: 'Which DB?', caller: callerOf(agent) })
      const card = h.store.getNotification(asked.questionId)!
      await h.send(
        h.messenger.userMessage({ threadId: card.threadId, text: 'SQLite', replyTo: card.messageIds[0] }),
      )
      return { h, agent, card }
    }

    /** Polls until any delivery that was going to happen has (verification, idle wait). */
    async function settleDeliveries(h: Harness) {
      for (let i = 0; i < 3; i++) {
        h.clock.advance(20_000)
        await h.engine.tick()
        await h.engine.settle()
      }
    }

    it('is not typed into another agent type that took over the pane', async () => {
      const { h, agent, card } = await answeredUnknown()
      h.host.replaceInPane(agent.sessionId, { agentType: 'codex' })
      await settleDeliveries(h)
      expect(h.host.delivered).toHaveLength(0)
      expect(h.store.getNotification(card.id)?.sessionId).toBeNull()
    })

    it('is not typed into an agent that was in the pane before the question', async () => {
      const { h, agent, card } = await answeredUnknown((h, agent) => {
        // Another session of the same agent in the same pane, which Orcagram has known all along.
        h.host.addSession({
          agentType: 'claude',
          projectId: 'github:acme/shop',
          terminal: {
            ...agent.terminal!,
            handle: 'term_other',
            incarnationId: agent.terminal!.incarnationId,
          },
        })
      })
      h.host.endSession(agent.sessionId) // the asking agent is gone before Orca ever named it
      await settleDeliveries(h)
      expect(h.host.delivered).toHaveLength(0)
      expect(h.store.getNotification(card.id)?.sessionId).toBeNull()
    })

    it('is not typed into any agent when it is not known which agent asked', async () => {
      const { h, agent, card } = await answeredUnknown((h, agent) => h.host.unidentified.add(agent.sessionId))
      expect(card.agentType).toBeNull()
      h.host.report(agent.sessionId)
      await settleDeliveries(h)
      expect(h.host.delivered).toHaveLength(0)
      expect(h.store.listDeliveries({ status: ['draft'] })).toHaveLength(0)
      expect(h.messenger.last(card.threadId).markdown).toContain('was **not** delivered')
    })

    it('is dropped once the question lapses, and the user is told it was not delivered', async () => {
      const { h, agent, card } = await answeredUnknown()
      h.clock.advance(86_400_000 + 1)
      h.host.report(agent.sessionId) // too late: whatever it does now, it is past this question
      await h.engine.tick()
      expect(h.host.delivered).toHaveLength(0)
      expect(h.store.listDeliveries({ status: ['draft'] })).toHaveLength(0)
      const told = h.messenger.last(card.threadId)
      expect(told.markdown).toContain('was **not** delivered')
      expect(told.replyTo).toBe(card.messageIds[0])
    })
  })

  it('takes the buttons off the part of a long card that carries them once answered', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    h.messenger.textLimit = 60
    const asked = await h.engine.ask({
      question: 'Which of these databases should the service use? '.repeat(3),
      options: [{ label: 'Postgres', value: 'pg' }],
      caller: callerOf(claude),
    })
    expect(asked.messageIds.length).toBeGreaterThan(1)
    const last = h.messenger.messages.get(asked.messageIds.at(-1)!)!
    expect(last.buttons.flat().map((b) => b.text)).toEqual(['Postgres'])

    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'SQLite after all',
        replyTo: asked.messageIds[0],
      }),
    )
    expect(last.buttons).toEqual([])
  })

  it('takes the buttons off a cancelled long card', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    h.messenger.textLimit = 60
    const asked = await h.engine.ask({
      question: 'Which of these databases should the service use? '.repeat(3),
      options: [{ label: 'Postgres', value: 'pg' }],
      caller: callerOf(claude),
    })
    await h.engine.cancelQuestion(asked.questionId)
    expect(h.messenger.messages.get(asked.messageIds.at(-1)!)!.buttons).toEqual([])
  })

  it('expires unanswered questions', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const asked = await h.engine.ask({ question: 'Anyone?', expiresInSec: 60, caller: callerOf(claude) })
    h.clock.advance(61_000)
    await h.engine.tick()
    expect((await h.engine.getReply(asked.questionId, 0)).status).toBe('expired')
  })

  it('shows on the card that the question expired instead of leaving its buttons', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const asked = await h.engine.ask({
      question: 'Deploy?',
      options: [{ label: 'Yes', value: 'yes' }],
      expiresInSec: 60,
      caller: callerOf(claude),
    })
    h.clock.advance(61_000)
    await h.engine.tick()
    const card = h.messenger.messages.get(asked.messageIds[0]!)!
    expect(card.buttons.flat().map((b) => b.text)).toEqual(['⌛ Expired, no answer'])
  })
})

describe('"Who is waiting for me?"', () => {
  it('lists open questions with links and agents stuck in dialogs', async () => {
    const h = createHarness()
    const { claude, codex2 } = await twoProjects(h)
    const asked = await h.engine.ask({ question: 'Pick a colour', caller: callerOf(claude) })
    h.host.setState(codex2.sessionId, 'blocked')
    await h.engine.tick()

    const items = h.engine.waiting()
    expect(items.map((i) => i.kind)).toEqual(['question', 'agent_blocked'])
    expect(items[0]!.link).toBe(h.messenger.messageLink(asked.messageIds[0]!, h.threadOf('github:acme/shop')))

    await h.send(h.messenger.userMessage({ text: '/waiting' }))
    const list = h.messenger.last(null).markdown
    expect(list).toContain('Waiting for you')
    expect(list).toContain('Pick a colour')
  })

  it('hides questions of agents that have ended', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    await h.engine.ask({ question: 'Still there?', caller: callerOf(claude) })
    h.host.endSession(claude.sessionId)
    await h.engine.tick()
    expect(h.engine.waiting()).toHaveLength(0)
  })
})

describe('notification details', () => {
  it('deduplicates identical notifications from one agent', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const first = await h.engine.notify({ type: 'error', message: 'Build failed', caller: callerOf(claude) })
    const second = await h.engine.notify({ type: 'error', message: 'Build failed', caller: callerOf(claude) })
    expect(second.deduplicated).toBe(true)
    expect(second.notificationId).toBe(first.notificationId)
    expect(h.messenger.sent()).toHaveLength(1)
  })

  it('posts once when the same notification arrives twice at the same time', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const send = () => h.engine.notify({ type: 'error', message: 'Build failed', caller: callerOf(claude) })
    const [a, b] = await Promise.all([send(), send()])
    expect(h.messenger.sent().filter((m) => m.markdown.includes('Build failed'))).toHaveLength(1)
    expect([a.deduplicated, b.deduplicated]).toEqual([false, true])
    expect(b.notificationId).toBe(a.notificationId)
  })

  it('lets a waiting duplicate post itself when the first one could not be posted', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const sendText = h.messenger.sendText.bind(h.messenger)
    let calls = 0
    h.messenger.sendText = async (threadId, message) => {
      if (++calls === 1) throw new Error('mock: Telegram is down')
      return sendText(threadId, message)
    }
    const send = () => h.engine.notify({ type: 'error', message: 'Build failed', caller: callerOf(claude) })
    const [a, b] = await Promise.allSettled([send(), send()])
    expect(a.status).toBe('rejected')
    expect(b).toMatchObject({ status: 'fulfilled', value: { deduplicated: false } })
    expect(h.messenger.sent().filter((m) => m.markdown.includes('Build failed'))).toHaveLength(1)
  })

  it('sends progress silently and errors loudly; /mute silences a project', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    await h.engine.notify({ type: 'progress', message: '50%', caller: callerOf(claude) })
    expect(h.messenger.last().silent).toBe(true)
    await h.engine.notify({ type: 'error', message: 'boom', caller: callerOf(claude) })
    expect(h.messenger.last().silent).toBe(false)

    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/shop'), text: '/mute 2h' }))
    await h.engine.notify({ type: 'error', message: 'boom again', caller: callerOf(claude) })
    expect(h.messenger.last().silent).toBe(true)
  })

  it('recreates a topic that was deleted in Telegram', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const old = h.threadOf('github:acme/shop')
    h.messenger.deleteThread(old)
    const sent = await h.engine.notify({ type: 'info', message: 'still here', caller: callerOf(claude) })
    expect(sent.threadId).not.toBe(old)
    expect(sent.threadId).toBe(h.threadOf('github:acme/shop'))
  })

  it('marks messages from outside an agent session as not routable', async () => {
    const h = createHarness()
    await twoProjects(h)
    const sent = await h.engine.notify({ type: 'info', message: 'cron finished', project: 'blog' })
    expect(sent.routable).toBe(false)
    expect(sent.threadId).toBe(h.threadOf('github:acme/blog'))
    await h.send(
      h.messenger.userMessage({ threadId: sent.threadId, text: 'thanks', replyTo: sent.messageIds[0] }),
    )
    expect(h.host.delivered).toHaveLength(0)
    expect(h.messenger.last().markdown).toContain('not linked to an agent session')
  })

  it('rejects invalid requests with a clear error', async () => {
    const h = createHarness()
    await expect(h.engine.notify({ message: '' })).rejects.toMatchObject({ code: 'invalid_request' })
  })
})
