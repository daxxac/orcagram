import { describe, expect, it } from 'vitest'
import { callerOf, createHarness, twoProjects } from './harness.js'

describe('notifications land in the right topic, bound to their session', () => {
  it('creates one topic per project and posts each agent into its own topic', async () => {
    const h = createHarness()
    const { claude, codex2 } = await twoProjects(h)

    expect([...h.messenger.threads.values()].map((t) => t.title).sort()).toEqual(['📄 blog', '🛍 shop'])

    const a = await h.engine.notify({
      type: 'question',
      title: 'Payments',
      message: 'Retry the webhook?',
      caller: callerOf(claude),
    })
    const b = await h.engine.notify({ type: 'success', message: 'Blog deployed', caller: callerOf(codex2) })

    expect(a.routable).toBe(true)
    expect(a.threadId).toBe(h.threadOf('github:acme/shop'))
    expect(b.threadId).toBe(h.threadOf('github:acme/blog'))
    const card = h.messenger.messages.get(a.messageIds[0]!)!
    expect(card.markdown).toContain('🟣 **Claude Code** · `feature/stripe`')
    expect(card.markdown).toContain('❓ **Decision needed** — Payments')
    expect(h.store.getBinding(a.messageIds[0]!)?.sessionId).toBe(claude.sessionId)
  })

  it('sync is idempotent and never duplicates topics', async () => {
    const h = createHarness()
    await twoProjects(h)
    await h.engine.sync()
    await h.engine.sync()
    expect(h.messenger.threads.size).toBe(2)
  })
})

describe('Scenario A / E — a reply reaches exactly the session that wrote the message', () => {
  it('routes replies to Claude and to Codex separately, even to old messages', async () => {
    const h = createHarness()
    const { claude, codex1 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/shop')
    const fromClaude = await h.engine.notify({
      type: 'question',
      message: 'Use Stripe?',
      caller: callerOf(claude),
    })
    const fromCodex = await h.engine.notify({
      type: 'info',
      message: 'Tests green',
      caller: callerOf(codex1),
    })

    await h.send(
      h.messenger.userMessage({ threadId: thread, text: 'yes, Stripe', replyTo: fromClaude.messageIds[0] }),
    )
    await h.send(
      h.messenger.userMessage({ threadId: thread, text: 'great', replyTo: fromCodex.messageIds[0] }),
    )

    expect(h.host.delivered.map((d) => [d.sessionId, d.text.split('\n').pop()])).toEqual([
      [claude.sessionId, 'yes, Stripe'],
      [codex1.sessionId, 'great'],
    ])
    expect(h.host.delivered[0]!.text).toContain('Telegram reply to: "Use Stripe?"')
  })

  it('survives a restart: bindings live in the store', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const sent = await h.engine.notify({ type: 'question', message: 'Ship it?', caller: callerOf(claude) })

    const after = h.restart()
    await after.send(
      after.messenger.userMessage({
        threadId: after.threadOf('github:acme/shop'),
        text: 'ship',
        replyTo: sent.messageIds[0],
      }),
    )
    expect(after.host.delivered).toHaveLength(1)
    expect(after.host.delivered[0]!.sessionId).toBe(claude.sessionId)
  })

  it('marks delivery with reactions', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const sent = await h.engine.notify({ type: 'question', message: 'Ok?', caller: callerOf(claude) })
    const msg = h.messenger.userMessage({
      threadId: h.threadOf('github:acme/shop'),
      text: 'ok',
      replyTo: sent.messageIds[0],
    })
    await h.send(msg)
    expect(h.messenger.reactions.get(msg.messageId)).toBe('👍')
  })
})

describe('Scenario D — the agent is gone: nothing is ever typed into a bare shell', () => {
  it('refuses delivery after the agent exited and offers alternatives', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const sent = await h.engine.notify({ type: 'question', message: 'Continue?', caller: callerOf(claude) })
    h.host.endSession(claude.sessionId)

    const msg = h.messenger.userMessage({
      threadId: h.threadOf('github:acme/shop'),
      text: 'continue',
      replyTo: sent.messageIds[0],
    })
    await h.send(msg)

    expect(h.host.delivered).toHaveLength(0)
    expect(h.messenger.reactions.get(msg.messageId)).toBe('🤷')
    const notice = h.messenger.last()
    expect(notice.markdown).toContain('has ended')
    const labels = notice.buttons.flat().map((b) => b.text)
    expect(labels).toContain('👥 Another agent')
    expect(labels).toContain('🚀 New session')
    expect(labels).not.toContain('🔁 Resume') // the mock host has no resume capability
  })

  it('types a button answer on a card into its live agent and marks the card', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    await h.engine.notify({
      type: 'question',
      message: 'Deploy?',
      actions: [
        { label: 'Yes', value: 'yes' },
        { label: 'No', value: 'no' },
      ],
      caller: callerOf(claude),
    })
    const yes = h.messenger.findButton((b) => b.text === 'Yes')
    await h.send(h.messenger.press(yes.message, yes.button))
    expect(h.host.delivered).toEqual([expect.objectContaining({ sessionId: claude.sessionId })])
    expect(h.host.delivered[0]!.text).toContain('yes')
    expect(yes.message.buttons?.flat().map((b) => b.text)).toEqual(['✅ Yes'])
    expect(h.messenger.reactions.get(yes.message.id)).toBe('👍')
    expect(h.messenger.sent(yes.message.threadId)).toEqual([yes.message])
  })

  it('answers a button on the card of an agent that has ended like a reply: nothing typed, choices offered', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    await h.engine.notify({
      type: 'question',
      message: 'Deploy?',
      actions: [{ label: 'Yes', value: 'yes' }],
      caller: callerOf(claude),
    })
    h.host.endSession(claude.sessionId)
    const yes = h.messenger.findButton((b) => b.text === 'Yes')
    await h.send(h.messenger.press(yes.message, yes.button))

    expect(h.host.delivered).toHaveLength(0)
    expect(h.messenger.last().markdown).toContain('has ended')
  })

  it('refuses delivery when another session took over the pane', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const sent = await h.engine.notify({ type: 'question', message: 'Continue?', caller: callerOf(claude) })
    h.host.replaceInPane(claude.sessionId, { agentType: 'claude' })

    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'go',
        replyTo: sent.messageIds[0],
      }),
    )
    expect(h.host.delivered).toHaveLength(0)
    expect(h.messenger.last().markdown).toContain('now runs something else')
  })

  it('can redirect the message to another live agent', async () => {
    const h = createHarness()
    const { claude, codex1 } = await twoProjects(h)
    const sent = await h.engine.notify({ type: 'question', message: 'Continue?', caller: callerOf(claude) })
    h.host.endSession(claude.sessionId)
    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'go on',
        replyTo: sent.messageIds[0],
      }),
    )

    const other = h.messenger.findButton((b) => b.text === '👥 Another agent')
    await h.send(h.messenger.press(other.message, other.button))
    const codexButton = h.messenger.findButton((b) => b.text.includes('Codex'))
    await h.send(h.messenger.press(codexButton.message, codexButton.button))

    expect(h.host.delivered).toHaveLength(1)
    expect(h.host.delivered[0]!.sessionId).toBe(codex1.sessionId)
  })
})

describe('Scenario B — a message without a reply', () => {
  it('goes straight to the only live agent of the project', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    await h.send(
      h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: 'add an RSS feed' }),
    )
    expect(h.host.delivered).toEqual([
      expect.objectContaining({ sessionId: codex2.sessionId, text: 'add an RSS feed' }),
    ])
  })

  it('asks whom to send it to when several agents are live', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const thread = h.threadOf('github:acme/shop')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'status?' })
    await h.send(msg)
    expect(h.host.delivered).toHaveLength(0)
    const prompt = h.messenger.last()
    expect(prompt.markdown).toBe('Who should get this message?')

    const pick = h.messenger.findButton((b) => b.text.startsWith('🟣 Claude Code'))
    await h.send(h.messenger.press(pick.message, pick.button))
    expect(h.host.delivered.map((d) => d.sessionId)).toEqual([claude.sessionId])
    // No "delivered" message: the picker goes away and the message gets 👍.
    expect(prompt.deleted).toBe(true)
    expect(h.messenger.reactions.get(msg.messageId)).toBe('👍')
    expect(h.messenger.sent(thread)).toHaveLength(0)

    // The keyboard is one-time: pressing again does nothing.
    await h.send(h.messenger.press(pick.message, pick.button))
    expect(h.host.delivered).toHaveLength(1)
    expect(h.messenger.answered.at(-1)?.text).toBe('Already done.')
  })

  it('takes the message to a new session although agents are live', async () => {
    const h = createHarness()
    await twoProjects(h)
    const thread = h.threadOf('github:acme/shop')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'start on the coupons' })
    await h.send(msg)
    const fresh = h.messenger.findButton((b) => b.text === '🚀 New session')
    await h.send(h.messenger.press(fresh.message, fresh.button))
    // The same bot message now asks which agent to start.
    expect(h.messenger.sent(thread)).toHaveLength(1)
    const codex = h.messenger.findButton((b) => b.text === '🚀 Codex')
    expect(codex.message.id).toBe(fresh.message.id)
    await h.send(h.messenger.press(codex.message, codex.button))
    expect(h.host.launched).toEqual([
      { projectId: 'github:acme/shop', agentType: 'codex', prompt: 'start on the coupons' },
    ])
    expect(h.host.delivered).toHaveLength(0)
    expect(h.messenger.reactions.get(msg.messageId)).toBe('👍')
  })

  it('offers no new session when the host cannot start one', async () => {
    const h = createHarness()
    h.host.caps = { ...h.host.caps, launch: false }
    await twoProjects(h)
    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/shop'), text: 'hello' }))
    const labels = h.messenger
      .last()
      .buttons.flat()
      .map((b) => b.text)
    expect(labels).toContain('✖ Cancel')
    expect(labels).not.toContain('🚀 New session')
  })

  it('cancels with 🙊 on the message and no message of its own', async () => {
    const h = createHarness()
    await twoProjects(h)
    const thread = h.threadOf('github:acme/shop')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'never mind' })
    await h.send(msg)
    const cancel = h.messenger.findButton((b) => b.text === '✖ Cancel')
    await h.send(h.messenger.press(cancel.message, cancel.button))
    expect(cancel.message.deleted).toBe(true)
    expect(h.messenger.reactions.get(msg.messageId)).toBe('🙊')
    expect(h.messenger.sent(thread)).toHaveLength(0)
    expect(h.host.delivered).toHaveLength(0)
  })

  it('offers to start an agent when none is live', async () => {
    const h = createHarness()
    h.host.addProject('github:acme/empty', 'empty')
    await h.engine.sync()
    const msg = h.messenger.userMessage({
      threadId: h.threadOf('github:acme/empty'),
      text: 'scaffold the app',
    })
    await h.send(msg)
    const start = h.messenger.findButton((b) => b.text === '🚀 Claude Code')
    await h.send(h.messenger.press(start.message, start.button))
    expect(h.host.launched).toEqual([
      { projectId: 'github:acme/empty', agentType: 'claude', prompt: 'scaffold the app' },
    ])
    // The message went out as the first prompt: 👍, and the offer goes away.
    expect(start.message.deleted).toBe(true)
    expect(h.messenger.reactions.get(msg.messageId)).toBe('👍')
  })

  it('passes agent slash commands written with a double slash', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '//compact' }))
    expect(h.host.delivered).toEqual([
      expect.objectContaining({ sessionId: codex2.sessionId, text: '/compact' }),
    ])
  })

  it('leaves topics that Orcagram does not own alone', async () => {
    const h = createHarness()
    await twoProjects(h)
    const foreignThread = 2 // e.g. a product alerts topic
    await h.send(h.messenger.userMessage({ threadId: foreignThread, text: 'payment failed alert' }))
    expect(h.host.delivered).toHaveLength(0)
    expect(h.messenger.sent()).toHaveLength(0)
  })
})

describe('Scenario C — the agent is busy', () => {
  it('uses the native input queue of Claude/Codex while they work', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    h.host.setState(codex2.sessionId, 'working')
    await h.engine.tick()
    await h.send(
      h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: 'also fix the footer' }),
    )
    expect(h.host.delivered).toHaveLength(1)
    expect(h.host.delivered[0]!.interrupt).toBe(false)
  })

  it('holds messages while the agent shows its own dialog, then sends them in order', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    h.host.setState(codex2.sessionId, 'blocked')
    await h.engine.tick()
    const thread = h.threadOf('github:acme/blog')
    const first = h.messenger.userMessage({ threadId: thread, text: 'first' })
    const second = h.messenger.userMessage({ threadId: thread, text: 'second' })
    await h.send(first)
    await h.send(second)
    expect(h.host.delivered).toHaveLength(0)
    const notices = h.messenger.sent(thread).filter((m) => m.markdown.includes('waiting in its own dialog'))
    expect(notices).toHaveLength(2)
    expect(h.messenger.reactions.get(first.messageId)).toBe('✍')

    h.host.setState(codex2.sessionId, 'done')
    await h.engine.tick()
    expect(h.host.delivered.map((d) => d.text)).toEqual(['first', 'second'])
    // Delivered: 👍 on each message, the notices go away, and no confirmation is posted.
    expect(h.messenger.reactions.get(first.messageId)).toBe('👍')
    expect(h.messenger.reactions.get(second.messageId)).toBe('👍')
    expect(notices.every((m) => m.deleted)).toBe(true)
    expect(h.messenger.sent(thread).filter((m) => !m.deleted)).toHaveLength(0)
  })

  it('queues for unknown agents while they work, and interrupts only on request', async () => {
    const h = createHarness()
    h.host.addProject('github:acme/tool', 'tool')
    const grok = h.host.addSession({ agentType: 'grok', projectId: 'github:acme/tool', state: 'working' })
    await h.engine.sync()
    await h.engine.tick()
    await h.send(
      h.messenger.userMessage({ threadId: h.threadOf('github:acme/tool'), text: 'stop and rethink' }),
    )
    expect(h.host.delivered).toHaveLength(0)

    const now = h.messenger.findButton((b) => b.text === '⚡ Interrupt & send')
    await h.send(h.messenger.press(now.message, now.button))
    expect(h.host.delivered).toEqual([
      expect.objectContaining({ sessionId: grok.sessionId, interrupt: true }),
    ])
  })
})

describe('security', () => {
  it('ignores strangers in the group, for messages and buttons', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const sent = await h.engine.notify({
      type: 'approval',
      message: 'Deploy?',
      actions: [{ label: 'Yes', value: 'yes' }],
      caller: callerOf(claude),
    })
    const thread = h.threadOf('github:acme/shop')
    const before = h.messenger.sent().length
    await h.send(
      h.messenger.userMessage({
        threadId: thread,
        text: 'rm -rf /',
        replyTo: sent.messageIds[0],
        fromId: '999',
      }),
    )
    await h.send(h.messenger.userMessage({ threadId: thread, text: '/stop', fromId: '999' }))
    const yes = h.messenger.findButton((b) => b.text === 'Yes')
    await h.send(h.messenger.press(yes.message, yes.button, '999'))

    expect(h.host.delivered).toHaveLength(0)
    expect(h.host.stopped).toHaveLength(0)
    expect(h.messenger.sent().length).toBe(before)
    expect(h.store.getNotification(sent.notificationId)?.status).toBe('open')
  })

  it('ignores other chats and bots', async () => {
    const h = createHarness()
    await twoProjects(h)
    await h.send(h.messenger.userMessage({ chatId: '-100999', text: '/status' }))
    await h.send(
      h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: 'hi', isBot: true }),
    )
    expect(h.messenger.sent()).toHaveLength(0)
    expect(h.host.delivered).toHaveLength(0)
  })

  it('handles each Telegram update once', async () => {
    const h = createHarness()
    await twoProjects(h)
    const msg = h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: 'once' })
    await h.send(msg)
    await h.send(msg)
    expect(h.host.delivered).toHaveLength(1)
  })

  it('expires buttons', async () => {
    const h = createHarness()
    await twoProjects(h)
    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/shop'), text: 'hello' }))
    const pick = h.messenger.findButton((b) => b.text.startsWith('🟣 Claude Code'))
    h.clock.advance(25 * 3600 * 1000)
    await h.send(h.messenger.press(pick.message, pick.button))
    expect(h.host.delivered).toHaveLength(0)
    expect(h.messenger.answered.at(-1)?.text).toBe('This button has expired.')
  })

  it('never puts control characters into the terminal', async () => {
    const h = createHarness()
    await twoProjects(h)
    await h.send(
      h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: 'a\u001b[2Jb\u0007c' }),
    )
    expect(h.host.delivered[0]!.text).toBe('a[2Jbc')
  })
})
