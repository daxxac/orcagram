import { OrcagramError } from '@orcagram/shared'
import { describe, expect, it } from 'vitest'
import { finishedTurns } from '../src/relay.js'
import { callerOf, createHarness, FAKE_TOKEN_BODY, type Harness, twoProjects } from './harness.js'

/** One polling round, with the relay's transcript reads finished. */
async function poll(h: Harness): Promise<void> {
  await h.engine.tick()
  await h.engine.settle()
}

async function turn(h: Harness, sessionId: string, answer: string): Promise<void> {
  h.host.startTurn(sessionId)
  await poll(h)
  h.host.finishTurn(sessionId, answer)
  await poll(h)
}

describe('finishedTurns', () => {
  const user = (text: string) => ({ role: 'user' as const, text, clipped: false })
  const said = (text: string) => ({ role: 'assistant' as const, text, clipped: false })
  const tool = { role: 'tool' as const, text: '', clipped: false }

  it('reads the final words and the prompts of every turn, oldest first', () => {
    const entries = [
      user('old task'),
      said('Old answer.'),
      user('new task'),
      said('Looking.'),
      tool,
      user('also this'),
      tool,
      said('Both done.'),
    ]
    const old = { start: 0, end: 1, prompts: ['old task'], answer: 'Old answer.', clipped: false }
    expect(finishedTurns(entries, true)).toEqual([
      old,
      { start: 2, end: 7, prompts: ['new task', 'also this'], answer: 'Both done.', clipped: false },
    ])
    // Words the agent may still go on after end no turn; those before the next prompt did.
    expect(finishedTurns(entries, false)).toEqual([old])
  })

  it('knows a turn began at the start of the window only when a prompt opens it', () => {
    expect(finishedTurns([user('task'), said('Done.')], true)[0]?.start).toBe(0)
    expect(finishedTurns([tool, said('Done.')], true)[0]?.start).toBeNull()
  })

  it('finds nothing when no turn ended on words', () => {
    expect(finishedTurns([user('task'), tool], true)).toEqual([])
    expect(finishedTurns([], true)).toEqual([])
  })
})

describe('answers come back to Telegram', () => {
  it('posts the answer to a message from Telegram as a reply to it, once', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' })
    await h.send(msg)
    expect(h.host.delivered.map((d) => d.text)).toEqual(['how are the tests?'])

    await turn(h, codex2.sessionId, 'All **42** tests pass.')
    const answer = h.messenger.last(thread)
    expect(answer.markdown).toBe('⚪ **Codex** · `main`\nAll **42** tests pass.')
    expect(answer.replyTo).toBe(msg.messageId)
    expect(answer.silent).toBe(false)

    await poll(h)
    h.host.setState(codex2.sessionId, 'done') // more activity, same turn
    await poll(h)
    expect(h.messenger.sent(thread).filter((m) => m.markdown.includes('42'))).toHaveLength(1)

    // Replying to the answer goes on with the same agent.
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'great', replyTo: answer.id }))
    expect(h.host.delivered.at(-1)).toMatchObject({ sessionId: codex2.sessionId })
  })

  it('mirrors turns started in the terminal silently, with the prompt quoted', async () => {
    const h = createHarness({ relay: { mirror: true } })
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.host.typeInTerminal(codex2.sessionId, 'refactor the parser')
    await turn(h, codex2.sessionId, 'Refactored.')
    const post = h.messenger.last(thread)
    expect(post.markdown).toBe('⚪ **Codex** · `main`\n> 🖥 refactor the parser\n\nRefactored.')
    expect(post.silent).toBe(true)
    expect(post.replyTo).toBeNull()
  })

  it('quotes pasted text without the transcript markup around it', async () => {
    const h = createHarness({ relay: { mirror: true } })
    const { codex2 } = await twoProjects(h)
    h.host.typeInTerminal(codex2.sessionId, '<pasted_content id="e6cc">#86 Amirim</pasted_content> fix it')
    await turn(h, codex2.sessionId, 'Fixed.')
    expect(h.messenger.last(h.threadOf('github:acme/blog')).markdown).toContain('> 🖥 \\#86 Amirim fix it')
  })

  it('/mirror off keeps the topic to answers to your own messages', async () => {
    const h = createHarness({ relay: { mirror: true } })
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const off = h.messenger.userMessage({ threadId: thread, text: '/mirror off' })
    await h.send(off)
    expect(h.messenger.reactions.get(off.messageId)).toBe('👌')

    h.host.typeInTerminal(codex2.sessionId, 'refactor the parser')
    await turn(h, codex2.sessionId, 'Refactored.')
    expect(h.messenger.sent(thread)).toHaveLength(0)

    const msg = h.messenger.userMessage({ threadId: thread, text: 'and the docs?' })
    await h.send(msg)
    await turn(h, codex2.sessionId, 'Docs updated.')
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
  })

  it('does not post what agents said before Orcagram saw them', async () => {
    const h = createHarness()
    h.host.addProject('github:acme/shop', 'shop')
    const s = h.host.addSession({ agentType: 'claude', projectId: 'github:acme/shop' })
    h.host.typeInTerminal(s.sessionId, 'old question')
    h.host.finishTurn(s.sessionId, 'Old answer.')
    await h.engine.sync()
    await poll(h)
    h.host.setState(s.sessionId, 'done') // activity without a new turn
    await poll(h)
    expect(h.messenger.sent(h.threadOf('github:acme/shop'))).toHaveLength(0)
  })

  it('waits for the turn that takes a message the agent had queued', async () => {
    const h = createHarness({ relay: { mirror: true } })
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.host.typeInTerminal(codex2.sessionId, 'first task')
    await turn(h, codex2.sessionId, 'First task done.')
    h.host.typeInTerminal(codex2.sessionId, 'long task')
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    const msg = h.messenger.userMessage({ threadId: thread, text: 'one more thing' })
    await h.send(msg)
    // An agent that keeps typed input in its own queue until the running turn ends.
    const entries = h.host.transcripts.get(codex2.sessionId)!
    h.host.transcripts.set(
      codex2.sessionId,
      entries.filter((e) => e.text !== 'one more thing'),
    )
    h.host.finishTurn(codex2.sessionId, 'Long task done.')
    await poll(h)
    const first = h.messenger.last(thread)
    expect(first.markdown).toContain('Long task done.')
    expect(first.replyTo).toBeNull() // mirrored, not taken for the answer

    h.host.typeInTerminal(codex2.sessionId, 'one more thing')
    await turn(h, codex2.sessionId, 'The one more thing is done.')
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
  })

  it('answers the first prompt of an agent started from Telegram', async () => {
    const h = createHarness()
    h.host.launchReportsSession = false
    h.host.addProject('github:acme/empty', 'empty')
    await h.engine.sync()
    const thread = h.threadOf('github:acme/empty')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'scaffold the app' })
    await h.send(msg)
    const start = h.messenger.findButton((b) => b.text === '🚀 Claude Code')
    await h.send(h.messenger.press(start.message, start.button))
    const [launched] = [...h.host.sessions.values()]
    h.host.typeInTerminal(launched!.sessionId, 'scaffold the app')
    await poll(h)
    h.host.finishTurn(launched!.sessionId, 'Scaffolded.')
    await poll(h)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
    expect(h.messenger.last(thread).markdown).toContain('Scaffolded.')
  })

  it('redacts secrets from answers it relays', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'which token?' }))
    await turn(h, codex2.sessionId, `It is ghp_${FAKE_TOKEN_BODY}.`)
    expect(h.messenger.last(thread).markdown).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz')
  })
})

describe('relay reliability', () => {
  it('does not mirror terminal turns unless asked to', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    h.host.typeInTerminal(codex2.sessionId, 'refactor the parser')
    await turn(h, codex2.sessionId, 'Refactored.')
    expect(h.messenger.sent(h.threadOf('github:acme/blog'))).toHaveLength(0)
  })

  it('posts the answer on a later poll when Telegram failed the first time', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' })
    await h.send(msg)
    const sendText = h.messenger.sendText.bind(h.messenger)
    h.messenger.sendText = async () => {
      throw new Error('mock: Telegram is down')
    }
    await turn(h, codex2.sessionId, 'All tests pass.')
    expect(h.messenger.sent(thread)).toHaveLength(0)

    h.messenger.sendText = sendText
    h.clock.advance(5_000) // the first retry waits 5 s
    await poll(h)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
    expect(h.messenger.last(thread).markdown).toContain('All tests pass.')
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(1)
  })

  it('tries a failed post a bounded number of times, waiting longer each time, then gives up', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' }))
    let attempts = 0
    h.messenger.sendText = async () => {
      attempts++
      throw new Error('mock: Telegram is down')
    }
    await turn(h, codex2.sessionId, 'All tests pass.')
    expect(attempts).toBe(1)
    await poll(h)
    expect(attempts).toBe(1) // not on every poll: the next attempt waits

    for (const [wait, total] of [
      [5_000, 2],
      [10_000, 3],
      [20_000, 4],
      [40_000, 5],
      [80_000, 6],
    ] as const) {
      h.clock.advance(wait - 1)
      await poll(h)
      expect(attempts).toBe(total - 1)
      h.clock.advance(1)
      await poll(h)
      expect(attempts).toBe(total)
    }
    h.clock.advance(3_600_000)
    await poll(h)
    expect(attempts).toBe(6)
    expect(h.logs.records.some((r) => r.msg === 'giving up posting the agent answer')).toBe(true)
  })

  it('counts attempts per turn: a new turn is not given up on for the failures of an older one', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const sendText = h.messenger.sendText.bind(h.messenger)
    h.messenger.sendText = async () => {
      throw new Error('mock: Telegram is down')
    }
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'first?' }))
    await turn(h, codex2.sessionId, 'First answer.')
    for (const wait of [5_000, 10_000, 20_000, 40_000]) {
      h.clock.advance(wait)
      await poll(h)
    } // five failed attempts at the first turn

    await h.send(h.messenger.userMessage({ threadId: thread, text: 'second?' }))
    await turn(h, codex2.sessionId, 'Second answer.') // fails once
    h.messenger.sendText = sendText
    h.clock.advance(5_000)
    await poll(h)
    expect(h.messenger.last(thread).markdown).toContain('Second answer.')
  })

  it('reads the transcript of a failed turn a bounded number of times when it cannot be read', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.messenger.sendText = async () => {
      throw new Error('mock: Telegram is down')
    }
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' }))
    await turn(h, codex2.sessionId, 'All tests pass.')
    let reads = 0
    h.host.readTranscript = async () => {
      reads++
      throw new Error('mock: transcript unreadable')
    }
    for (let i = 0; i < 20; i++) {
      await poll(h)
      h.clock.advance(3_600_000)
    }
    expect(reads).toBe(5) // attempts 2..6; the first was the failed post
  })

  it('posts the answer when the transcript could not be read as the turn ended', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' }))
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    const read = h.host.readTranscript.bind(h.host)
    let fail = true
    h.host.readTranscript = async (...args) => {
      if (fail) {
        fail = false
        throw new Error('mock: transcript unreadable for a moment')
      }
      return read(...args)
    }
    h.host.finishTurn(codex2.sessionId, 'All tests pass.')
    await poll(h)
    expect(fail).toBe(false)
    expect(h.messenger.sent(thread)).toHaveLength(0)
    h.clock.advance(5_000)
    await poll(h)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: expect.any(Number) })
    expect(h.messenger.last(thread).markdown).toContain('All tests pass.')
  })

  it('leaves a failed turn to the next one once the agent is working again', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.messenger.sendText = async () => {
      throw new Error('mock: Telegram is down')
    }
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' }))
    await turn(h, codex2.sessionId, 'All tests pass.')
    h.host.startTurn(codex2.sessionId)
    let reads = 0
    const read = h.host.readTranscript.bind(h.host)
    h.host.readTranscript = async (...args) => {
      reads++
      return read(...args)
    }
    for (let i = 0; i < 10; i++) {
      h.clock.advance(3_600_000)
      await poll(h)
    }
    expect(reads).toBe(1)
  })

  it('does not try again what Telegram refused for good', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' }))
    let attempts = 0
    h.messenger.sendText = async () => {
      attempts++
      throw new OrcagramError('forbidden', 'mock: the bot may not post here')
    }
    await turn(h, codex2.sessionId, 'All tests pass.')
    h.clock.advance(3_600_000)
    await poll(h)
    expect(attempts).toBe(1)
  })

  it('posts the rest of a long answer cut short, after the parts that went out, never twice', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' }))
    h.messenger.textLimit = 40
    h.messenger.failTextAfterParts = 1
    const answer = 'All tests pass. '.repeat(8).trim()
    await turn(h, codex2.sessionId, answer)
    const first = h.messenger.sent(thread)
    expect(first).toHaveLength(1)

    h.clock.advance(5_000)
    await poll(h)
    await poll(h)
    const parts = h.messenger.sent(thread)
    const whole = parts.map((m) => m.markdown).join('')
    expect(whole).toBe(`⚪ **Codex** · \`main\`\n${answer}`)
    // Every part is bound like the first: a reply to any of them goes to the agent.
    const notificationId = h.store.getBinding(parts[0]!.id)?.notificationId
    expect(h.store.getNotification(notificationId!)?.messageIds).toEqual(parts.map((m) => m.id))
    for (const part of parts) expect(h.store.getBinding(part.id)?.sessionId).toBe(codex2.sessionId)
  })

  it("keeps a message the agent queued for later through the session's first turn", async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.host.typeInTerminal(codex2.sessionId, 'first task')
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    const msg = h.messenger.userMessage({ threadId: thread, text: 'one more thing' })
    await h.send(msg)
    // The agent keeps the typed message in its own queue until the running turn ends.
    const entries = h.host.transcripts.get(codex2.sessionId)!
    h.host.transcripts.set(
      codex2.sessionId,
      entries.filter((e) => e.text !== 'one more thing'),
    )
    h.host.finishTurn(codex2.sessionId, 'First task done.') // the whole first turn is in view
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(0) // not taken for the answer to the message

    h.host.typeInTerminal(codex2.sessionId, 'one more thing')
    await turn(h, codex2.sessionId, 'The one more thing is done.')
    expect(h.messenger.sent(thread)).toHaveLength(1)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
    expect(h.messenger.last(thread).markdown).toContain('The one more thing is done.')
  })
})

describe('answers of an agent that is never seen at rest', () => {
  it('posts the answer of a turn that ended with work left in the background', async () => {
    const h = createHarness()
    const { claude } = await twoProjects(h)
    const thread = h.threadOf('github:acme/shop')
    const card = await h.engine.notify({ type: 'info', message: 'hi', caller: callerOf(claude) })
    const ask = (text: string) =>
      h.messenger.userMessage({ threadId: thread, text, replyTo: card.messageIds[0] })
    const msg = ask('how is the build doing?')
    await h.send(msg)
    h.host.startTurn(claude.sessionId)
    await poll(h)
    h.host.finishTurn(claude.sessionId, 'Started it, waiting.', { background: true })
    await poll(h)
    expect(h.store.getSession(claude.sessionId)?.state).toBe('working')
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId, silent: false })
    expect(h.messenger.last(thread).markdown).toContain('Started it, waiting.')
    const posted = h.messenger.sent(thread).length
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(posted)

    // Woken by its background work, without a new prompt: a step on the way, then the result.
    h.host.finishTurn(claude.sessionId, 'Half way.', { background: true })
    await poll(h)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId, silent: true })
    h.host.finishTurn(claude.sessionId, 'The build is green.', { steps: 40 })
    await poll(h)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId, silent: false })
    expect(h.messenger.last(thread).markdown).toContain('The build is green.')

    // The conversation is over: what is typed in the terminal next is not an answer to it.
    const total = h.messenger.sent(thread).length
    h.host.typeInTerminal(claude.sessionId, 'refactor the parser')
    await turn(h, claude.sessionId, 'Refactored.')
    expect(h.messenger.sent(thread)).toHaveLength(total)
  })

  it('ends the conversation when a prompt is typed in the terminal meanwhile', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'watch the deploy' }))
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    h.host.finishTurn(codex2.sessionId, 'Watching.', { background: true })
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(1)
    h.host.typeInTerminal(codex2.sessionId, 'something else entirely')
    h.host.finishTurn(codex2.sessionId, 'Did something else.', { background: true })
    await poll(h)
    h.host.finishTurn(codex2.sessionId, 'And more of it.')
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(1)
  })

  it('answers a message whose turn was followed by the next one before a poll', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const first = h.messenger.userMessage({ threadId: thread, text: 'are the tests green?' })
    await h.send(first)
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    h.host.finishTurn(codex2.sessionId, 'All green.')
    const second = h.messenger.userMessage({ threadId: thread, text: 'then release it' })
    await h.send(second)
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: first.messageId })
    expect(h.messenger.last(thread).markdown).toContain('All green.')
    h.host.finishTurn(codex2.sessionId, 'Released.')
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(2)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: second.messageId })
  })

  it('looks again when the transcript is behind the end of the turn', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' }))
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    const before = [...h.host.transcripts.get(codex2.sessionId)!]
    h.host.finishTurn(codex2.sessionId, 'All tests pass.')
    const after = h.host.transcripts.get(codex2.sessionId)!
    h.host.transcripts.set(codex2.sessionId, before)
    h.host.turnStates.set(codex2.sessionId, 'working')
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(0)

    h.host.transcripts.set(codex2.sessionId, after)
    h.host.turnStates.set(codex2.sessionId, 'done')
    h.clock.advance(5_000)
    await poll(h)
    expect(h.messenger.last(thread).markdown).toContain('All tests pass.')
  })

  it('stops looking at a transcript that never shows the end of the turn', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    let reads = 0
    h.host.readTranscript = async () => {
      reads++
      return { state: 'unknown', entries: [{ role: 'tool', text: '', clipped: false }] }
    }
    h.host.setState(codex2.sessionId, 'done')
    for (let i = 0; i < 10; i++) {
      await poll(h)
      h.clock.advance(3_600_000)
    }
    expect(reads).toBe(4)
  })

  it('is not told to forget a turn by what an agent or a delivery says about the session', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'how are the tests?' }))
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    h.host.finishTurn(codex2.sessionId, 'All tests pass.')
    // The session is recorded again before the next poll sees the turn end.
    await h.engine.notify({ type: 'info', message: 'by the way', caller: callerOf(codex2) })
    await poll(h)
    expect(h.messenger.last(thread).markdown).toContain('All tests pass.')
  })

  it('posts what an agent said last when it left work in the background and Orcagram restarted', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'start the training' })
    await h.send(msg)
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    h.host.finishTurn(codex2.sessionId, 'Training runs.', { background: true })
    h.store.saveSession({ ...h.store.getSession(codex2.sessionId)!, lastAssistantMessage: 'Training runs.' })
    const after = h.restart()
    await poll(after)
    expect(after.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
  })
})

describe('which turn took a message', () => {
  it('does not take a short message for a part of an earlier prompt', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.host.typeInTerminal(codex2.sessionId, 'yes, but look at the parser first')
    await turn(h, codex2.sessionId, 'The parser is fine.')
    h.host.typeInTerminal(codex2.sessionId, 'long task')
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    const msg = h.messenger.userMessage({ threadId: thread, text: 'yes' })
    await h.send(msg)
    const entries = h.host.transcripts.get(codex2.sessionId)!
    h.host.transcripts.set(
      codex2.sessionId,
      entries.filter((e) => e.text !== 'yes'), // still in the agent's own queue
    )
    h.host.finishTurn(codex2.sessionId, 'Long task done.')
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(0)
    h.host.typeInTerminal(codex2.sessionId, 'yes')
    await turn(h, codex2.sessionId, 'Went ahead.')
    expect(h.messenger.sent(thread)).toHaveLength(1)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
  })

  it('answers the same text sent twice with the answer of each turn', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    for (const answer of ['Half done.', 'All done.']) {
      const msg = h.messenger.userMessage({ threadId: thread, text: 'status?' })
      await h.send(msg)
      await turn(h, codex2.sessionId, answer)
      expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
      expect(h.messenger.last(thread).markdown).toContain(answer)
      h.clock.advance(60_000)
    }
    expect(h.messenger.sent(thread)).toHaveLength(2)
  })

  it('answers from the final words alone when the host has no transcript of the agent', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.host.readTranscript = async (id) => {
      const words = h.host.sessions.get(id)?.lastAssistantMessage
      return { state: 'unknown', entries: words ? [{ role: 'assistant', text: words, clipped: false }] : [] }
    }
    // Twice the same words: two turns, two answers; more activity after them is neither.
    for (let i = 1; i <= 2; i++) {
      h.clock.advance(60_000)
      const msg = h.messenger.userMessage({ threadId: thread, text: `fix number ${i}` })
      await h.send(msg)
      h.clock.advance(4_000)
      h.host.startTurn(codex2.sessionId)
      await poll(h)
      h.clock.advance(4_000)
      h.host.finishTurn(codex2.sessionId, 'Done.')
      await poll(h)
      h.clock.advance(4_000)
      h.host.setState(codex2.sessionId, 'done')
      await poll(h)
      expect(h.messenger.sent(thread)).toHaveLength(i)
      expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
    }
  })

  it('does not take the words of the turn before for the answer to a message typed after it', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    h.host.readTranscript = async (id) => {
      await held
      const words = h.host.sessions.get(id)?.lastAssistantMessage
      return { state: 'unknown', entries: words ? [{ role: 'assistant', text: words, clipped: false }] : [] }
    }
    h.host.startTurn(codex2.sessionId)
    await h.engine.tick()
    h.host.finishTurn(codex2.sessionId, 'Older work done.')
    await h.engine.tick() // the look at that turn waits for the host
    h.clock.advance(1_000)
    h.engine.dispatch(h.messenger.userMessage({ threadId: thread, text: 'new work' }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.host.delivered.map((d) => d.text)).toEqual(['new work'])
    release()
    await h.engine.settle()
    expect(h.messenger.sent(thread)).toHaveLength(0)
  })
})

describe('answers that predate Orcagram watching', () => {
  it('answers a message whose turn outgrew the transcript window, even at first sight', async () => {
    const h = createHarness()
    h.host.addProject('github:acme/shop', 'shop')
    await h.engine.sync()
    const thread = h.threadOf('github:acme/shop')
    const s = h.host.addSession({ agentType: 'claude', projectId: 'github:acme/shop' })
    // Seen working while the message is typed, but not again until the long turn is over.
    await poll(h)
    const msg = h.messenger.userMessage({ threadId: thread, text: 'why no alert this morning?' })
    await h.send(msg)
    h.store.saveSession({ ...h.store.getSession(s.sessionId)!, activityAt: null })
    h.host.transcripts.set(s.sessionId, []) // the prompt scrolled out of Orca's window
    h.host.finishTurn(s.sessionId, 'Fixed and deployed; alerts arrive again.', { steps: 30 })
    await poll(h)
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
  })

  it('leaves alone a message an earlier, unseen turn answered', async () => {
    const h = createHarness()
    h.host.addProject('github:acme/shop', 'shop')
    await h.engine.sync()
    const thread = h.threadOf('github:acme/shop')
    const s = h.host.addSession({ agentType: 'claude', projectId: 'github:acme/shop' })
    await poll(h)
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'close the idle agents' }))
    h.host.finishTurn(s.sessionId, 'Closed 18 agents.')
    h.host.typeInTerminal(s.sessionId, 'make an animation')
    h.host.finishTurn(s.sessionId, 'Animation is in the README.')
    h.store.saveSession({ ...h.store.getSession(s.sessionId)!, activityAt: null })
    h.host.transcripts.set(s.sessionId, h.host.transcripts.get(s.sessionId)!.slice(-4))
    await poll(h)
    expect(h.messenger.sent(thread)).toHaveLength(0)
  })
})

describe('long answers', () => {
  it('says so when the host gave only the start of the answer, and posts the turn once', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'what changed?' })
    await h.send(msg)
    const start = 'Deployed both servers. '.repeat(60)
    h.host.startTurn(codex2.sessionId)
    await poll(h)
    h.host.finishTurn(codex2.sessionId, start, { clipped: true })
    await poll(h)
    const answer = h.messenger.last(thread)
    expect(answer.replyTo).toBe(msg.messageId)
    expect(answer.markdown).toContain(
      '✂️ _Orca passed on only the start of this answer; it is whole in Orca._',
    )

    // The same turn read again, now whole, is not posted a second time.
    const entries = h.host.transcripts.get(codex2.sessionId)!
    entries[entries.length - 1] = {
      role: 'assistant',
      text: `${start}Rollback is documented.`,
      clipped: false,
    }
    h.host.setState(codex2.sessionId, 'done')
    await poll(h)
    expect(h.messenger.sent(thread).filter((m) => m.markdown.includes('Deployed both servers'))).toHaveLength(
      1,
    )
  })

  it('hides Orca dispatch capabilities in answers', async () => {
    const h = createHarness({ relay: { mirror: true } })
    const { codex2 } = await twoProjects(h)
    h.host.typeInTerminal(codex2.sessionId, 'hand this over')
    await turn(h, codex2.sessionId, `Use dcap_${'AbCdEfGhIjKlMnOpQrStUvWx12'} to dispatch.`)
    const post = h.messenger.last(h.threadOf('github:acme/blog'))
    expect(post.markdown).not.toContain('dcap_')
    expect(post.markdown).toContain('‹redacted›')
  })
})
