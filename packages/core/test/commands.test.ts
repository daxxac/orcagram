import { describe, expect, it } from 'vitest'
import { parseCommand } from '../src/index.js'
import { callerOf, createHarness, FAKE_TOKEN_BODY, twoProjects } from './harness.js'

describe('commands', () => {
  it('parses commands with and without a bot name', () => {
    expect(parseCommand('/mute 2h')).toEqual({ name: 'mute', bot: null, args: '2h' })
    expect(parseCommand('/status@orcagram_bot')).toEqual({ name: 'status', bot: 'orcagram_bot', args: '' })
    expect(parseCommand('not a command')).toBeNull()
  })

  it('/status lists the agents of the topic', async () => {
    const h = createHarness()
    await twoProjects(h)
    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/shop'), text: '/status' }))
    const text = h.messenger.last().markdown
    expect(text).toContain('Claude Code · feature/stripe')
    expect(text).toContain('Codex · main')
  })

  it('/stop asks first, then stops only the confirmed agent', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const stop = h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '/stop' })
    await h.send(stop)
    expect(h.host.stopped).toHaveLength(0)
    const close = h.messenger.findButton((b) => b.text === '⏹ Close the terminal')
    await h.send(h.messenger.press(close.message, close.button))
    expect(h.host.stopped).toEqual([{ sessionId: codex2.sessionId, mode: 'close' }])
    // Done: 👌 on /stop, and the prompt goes away.
    expect(close.message.deleted).toBe(true)
    expect(h.messenger.reactions.get(stop.messageId)).toBe('👌')
    expect(h.messenger.sent(h.threadOf('github:acme/blog'))).toHaveLength(0)
  })

  it('/stop does nothing to a session that already ended', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const stop = h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '/stop' })
    await h.send(stop)
    h.host.endSession(codex2.sessionId)
    const close = h.messenger.findButton((b) => b.text === '⏹ Close the terminal')
    await h.send(h.messenger.press(close.message, close.button))
    expect(h.host.stopped).toHaveLength(0)
    expect(h.messenger.reactions.get(stop.messageId)).toBe('🤷')
    const why = h.messenger.last(h.threadOf('github:acme/blog'))
    expect(why.markdown).toContain('has already ended')
    expect(why.replyTo).toBe(stop.messageId)
  })

  it('/mute, /unmute and /sync answer with 👌 instead of a message', async () => {
    const h = createHarness()
    await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    for (const text of ['/mute 2h', '/unmute', '/sync']) {
      const cmd = h.messenger.userMessage({ threadId: thread, text })
      await h.send(cmd)
      expect(h.messenger.reactions.get(cmd.messageId)).toBe('👌')
    }
    expect(h.messenger.sent(thread)).toHaveLength(0)
  })

  it('/screen shows the terminal with secrets redacted', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    h.host.screens.set(codex2.sessionId, [`$ export GITHUB_TOKEN=ghp_${FAKE_TOKEN_BODY}`, 'done'])
    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '/screen' }))
    const text = h.messenger.last().markdown
    expect(text).toContain('done')
    expect(text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz')
  })

  it('/screen on a reply targets the agent that wrote the message', async () => {
    const h = createHarness()
    const { claude, codex1 } = await twoProjects(h)
    h.host.screens.set(claude.sessionId, ['claude screen'])
    h.host.screens.set(codex1.sessionId, ['codex screen'])
    const sent = await h.engine.notify({ message: 'hi', caller: callerOf(codex1) })
    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: '/screen',
        replyTo: sent.messageIds[0],
      }),
    )
    expect(h.messenger.last().markdown).toContain('codex screen')
  })

  it('/last shows the last assistant reply', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    h.host.transcripts.set(codex2.sessionId, [
      { role: 'user', text: 'do it', clipped: false },
      { role: 'assistant', text: 'Did it.', clipped: false },
    ])
    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '/last' }))
    expect(h.messenger.last().markdown).toContain('Did it.')
  })

  describe('secrets cut by what is shown', () => {
    const body = Array.from({ length: 70 }, (_, i) => `${String(i).padStart(2, '0')}${'Qk3x'.repeat(15)}`)
    const key = ['-----BEGIN OPENSSH PRIVATE KEY-----', ...body, '-----END OPENSSH PRIVATE KEY-----']

    it('/screen redacts it before keeping only the bottom of the screen', async () => {
      const h = createHarness()
      const { codex2 } = await twoProjects(h)
      h.host.screens.set(codex2.sessionId, ['$ cat ~/.ssh/id_ed25519', ...key, 'done'])
      await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '/screen' }))
      const text = h.messenger.last().markdown
      expect(text).toContain('done')
      for (const line of body) expect(text).not.toContain(line)
    })

    it('/last redacts before cutting the reply short, so a cut token is not left too short to spot', async () => {
      const h = createHarness()
      const { codex2 } = await twoProjects(h)
      const token = `ghp_${'Zq7'.repeat(12)}`
      // The cut at 3,500 characters leaves `ghp_` and 19 characters: one short of the token rule.
      const reply = `${'a'.repeat(3475)} ${token} and more`
      h.host.transcripts.set(codex2.sessionId, [
        { role: 'user', text: 'show the config', clipped: false },
        { role: 'assistant', text: reply, clipped: false },
      ])
      await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '/last' }))
      expect(h.messenger.last().markdown).not.toContain(token.slice(0, 15))
    })
  })

  it('/queue lists and cancels queued messages', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    h.host.setState(codex2.sessionId, 'blocked')
    await h.engine.tick()
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: 'later please' }))
    await h.send(h.messenger.userMessage({ threadId: thread, text: '/queue' }))
    expect(h.messenger.last().markdown).toContain('later please')
    const cancel = h.messenger.findButton((b) => b.text === '✖ 1')
    await h.send(h.messenger.press(cancel.message, cancel.button))
    h.host.setState(codex2.sessionId, 'done')
    await h.engine.tick()
    expect(h.host.delivered).toHaveLength(0)
  })

  it('/new starts an agent with a prompt', async () => {
    const h = createHarness()
    await twoProjects(h)
    const cmd = h.messenger.userMessage({
      threadId: h.threadOf('github:acme/blog'),
      text: '/new write tests',
    })
    await h.send(cmd)
    const codex = h.messenger.findButton((b) => b.text === '🚀 Codex')
    await h.send(h.messenger.press(codex.message, codex.button))
    expect(h.host.launched).toEqual([
      { projectId: 'github:acme/blog', agentType: 'codex', prompt: 'write tests' },
    ])
    expect(codex.message.deleted).toBe(true)
    expect(h.messenger.reactions.get(cmd.messageId)).toBe('👍')
  })

  it('/resume explains that resuming needs the plugin when the host cannot resume', async () => {
    const h = createHarness()
    await twoProjects(h)
    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '/resume' }))
    expect(h.messenger.last().markdown).toContain('plugin')
  })

  it('/resume lists recently ended sessions when the host can resume', async () => {
    const h = createHarness()
    h.host.caps = { ...h.host.caps, resume: true }
    const { codex2 } = await twoProjects(h)
    h.host.endSession(codex2.sessionId)
    await h.engine.tick()
    await h.send(h.messenger.userMessage({ threadId: h.threadOf('github:acme/blog'), text: '/resume' }))
    const resume = h.messenger.findButton((b) => b.text.startsWith('🔁'))
    await h.send(h.messenger.press(resume.message, resume.button))
    expect(h.host.resumed).toEqual([codex2.sessionId])
  })

  it('/help works everywhere and offers the waiting list', async () => {
    const h = createHarness({ locale: 'ru' })
    await h.send(h.messenger.userMessage({ text: '/help' }))
    const help = h.messenger.last(null)
    expect(help.markdown).toContain('Реплай')
    expect(help.buttons.flat().map((b) => b.text)).toContain('🟡 Кто меня ждёт?')
  })
})
