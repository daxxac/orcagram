import { describe, expect, it, vi } from 'vitest'
import { parseConfig } from '../src/config.js'
import type { InboundAttachment } from '../src/ports/messenger.js'
import type { Transcriber, TranscriptionResult } from '../src/ports/transcriber.js'
import { callerOf, createHarness, type Harness, twoProjects } from './harness.js'

/** A transcriber that answers only when the test lets it. */
class HeldTranscriber implements Transcriber {
  readonly engine = 'held'
  release!: () => void
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve
  })
  constructor(private readonly text: string) {}
  async available() {
    return { ok: true, detail: 'held' }
  }
  async transcribe(): Promise<TranscriptionResult> {
    await this.gate
    return { text: this.text, language: null, durationMs: 1 }
  }
}

const voiceNote = (size = 1000): InboundAttachment => ({
  fileId: 'voice-1',
  kind: 'voice',
  name: null,
  mime: 'audio/ogg',
  size,
})

const MB = 1024 * 1024

describe('voice messages keep their place', () => {
  it('delivers a voice note sent before a text message first, without holding up the topic', async () => {
    const transcriber = new HeldTranscriber('first, by voice')
    const h = createHarness({ voice: { autoSend: true } }, { transcriber })
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.engine.dispatch(h.messenger.userMessage({ threadId: thread, attachments: [voiceNote()] }))
    const text = h.messenger.userMessage({ threadId: thread, text: 'second, typed' })
    h.engine.dispatch(text)
    const status = h.messenger.userMessage({ threadId: thread, text: '/status' })
    h.engine.dispatch(status)
    // The command behind them is answered while the voice note is still being transcribed.
    await vi.waitFor(() =>
      expect(h.messenger.sent(thread).some((m) => m.replyTo === status.messageId)).toBe(true),
    )
    expect(h.messenger.reactions.get(text.messageId)).toBe('👀')
    expect(h.host.delivered).toEqual([])

    transcriber.release()
    await h.engine.settle()
    expect(h.host.delivered.map((d) => [d.sessionId, d.text])).toEqual([
      [codex2.sessionId, '(Telegram voice message, transcribed)\nfirst, by voice'],
      [codex2.sessionId, 'second, typed'],
    ])
  })

  it('refuses a voice note larger than the download limit before downloading it', async () => {
    const transcriber = new HeldTranscriber('never')
    const h = createHarness({}, { transcriber })
    await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const download = vi.spyOn(h.messenger, 'download')
    const msg = h.messenger.userMessage({ threadId: thread, attachments: [voiceNote(25 * MB)] })
    await h.send(msg)
    expect(download).not.toHaveBeenCalled()
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: msg.messageId })
    expect(h.messenger.last(thread).markdown).toContain('is larger than 20 MB')
  })
})

describe('attachments', () => {
  const doc = (size: number | null): InboundAttachment => ({
    fileId: 'doc-1',
    kind: 'document',
    name: 'report.pdf',
    mime: 'application/pdf',
    size,
  })

  it('delivers the text with a note when an attachment cannot be downloaded', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    h.messenger.failDownloads.set('doc-1', 'Bad Request: file is too big')
    const msg = h.messenger.userMessage({ threadId: thread, text: 'see the report', attachments: [doc(100)] })
    await h.send(msg)
    expect(h.host.delivered.map((d) => [d.sessionId, d.text])).toEqual([
      [
        codex2.sessionId,
        'see the report\n\n(Attachment "report.pdf" did not arrive: Bad Request: file is too big)',
      ],
    ])
    const notice = h.messenger.sent(thread).find((m) => m.replyTo === msg.messageId)
    expect(notice?.markdown).toContain('Could not download report\\.pdf')
    expect(h.logs.records.some((r) => r.msg === 'attachment download failed')).toBe(true)
  })

  it('refuses files over the limit from the size Telegram reports, without downloading', async () => {
    const h = createHarness()
    const { codex2 } = await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    const download = vi.spyOn(h.messenger, 'download')
    await h.send(
      h.messenger.userMessage({ threadId: thread, text: 'see the report', attachments: [doc(21 * MB)] }),
    )
    expect(download).not.toHaveBeenCalled()
    expect(h.host.delivered[0]).toMatchObject({ sessionId: codex2.sessionId })
    expect(h.host.delivered[0]!.text).toContain('(Attachment "report.pdf" did not arrive: larger than 20 MB)')
  })

  it('caps attachments.maxBytes at what the Bot API can download (20 MB)', () => {
    const base = { telegram: { chatId: '-100', ownerIds: ['1'] } }
    expect(parseConfig(base).attachments.maxBytes).toBe(20 * MB)
    expect(() => parseConfig({ ...base, attachments: { maxBytes: 50 * MB } })).toThrow()
  })
})

describe('commands addressed to a bot', () => {
  it('ignores commands for another bot instead of typing them into the agent', async () => {
    const h = createHarness()
    await twoProjects(h)
    h.engine.commands.setBotUsername('orcagram_test_bot')
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: '/status@other_bot' }))
    await h.send(h.messenger.userMessage({ threadId: thread, text: '/deploy@other_bot now' }))
    expect(h.host.delivered).toEqual([])
    expect(h.messenger.sent(thread)).toHaveLength(0)

    const ours = h.messenger.userMessage({ threadId: thread, text: '/frobnicate@orcagram_test_bot' })
    await h.send(ours)
    expect(h.host.delivered).toEqual([])
    expect(h.messenger.last(thread)).toMatchObject({ replyTo: ours.messageId })
    expect(h.messenger.last(thread).markdown).toContain('Unknown command')
  })

  it("while the bot's name is unknown, runs its own commands and types no addressed command", async () => {
    const h = createHarness()
    await twoProjects(h)
    h.engine.commands.setBotUsername(null)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, text: '/deploy@some_bot' }))
    expect(h.host.delivered).toEqual([])
    expect(h.messenger.sent(thread)).toHaveLength(0)

    await h.send(h.messenger.userMessage({ threadId: thread, text: '/status@whoever_bot' }))
    expect(h.messenger.last(thread).markdown).toContain('agents')
    expect(h.host.delivered).toEqual([])
  })
})

describe('after a session ended', () => {
  /** A reply to Claude's card after Claude exited: the "session ended" notice with its buttons. */
  async function endedReply(h: Harness) {
    h.host.caps = { ...h.host.caps, resume: true }
    const { claude } = await twoProjects(h)
    const card = await h.engine.notify({ type: 'question', message: 'Continue?', caller: callerOf(claude) })
    h.host.endSession(claude.sessionId)
    await h.engine.tick()
    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/shop'),
        text: 'go on',
        replyTo: card.messageIds[0],
      }),
    )
    const delivery = h.store.listDeliveries({ status: ['failed'] })[0]!
    return { claude, delivery }
  }

  it('does not offer another agent for a message cancelled meanwhile', async () => {
    const h = createHarness()
    const { delivery } = await endedReply(h)
    const other = h.messenger.findButton((b) => b.text === '👥 Another agent')
    h.engine.delivery.cancel(delivery.id)
    await h.send(h.messenger.press(other.message, other.button))
    expect(h.store.getDelivery(delivery.id)?.status).toBe('cancelled')
    expect(other.message.markdown).toBe('This message is no longer waiting: it was cancelled or sent.')
    expect(other.message.buttons).toEqual([])
  })

  it('stops waiting for a resumed agent on shutdown and says the message was not sent', async () => {
    const h = createHarness()
    await endedReply(h)
    const resume = h.messenger.findButton((b) => b.text === '🔁 Resume')
    h.host.reachable = false // the resumed agent never shows up in a listing
    h.engine.dispatch(h.messenger.press(resume.message, resume.button))
    await vi.waitFor(() => expect(h.host.resumed).toHaveLength(1))
    const started = Date.now()
    await h.engine.stop()
    expect(Date.now() - started).toBeLessThan(1000)
    expect(resume.message.markdown).toContain('has not reported in')
    expect(h.host.delivered).toEqual([])
  })

  it('says so when the resumed agent never reports in', async () => {
    const h = createHarness()
    await endedReply(h)
    const resume = h.messenger.findButton((b) => b.text === '🔁 Resume')
    h.host.reachable = false
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      h.engine.dispatch(h.messenger.press(resume.message, resume.button))
      await vi.advanceTimersByTimeAsync(61_000)
      await h.engine.settle()
    } finally {
      vi.useRealTimers()
    }
    expect(resume.message.markdown).toContain('has not reported in')
    expect(h.host.delivered).toEqual([])
  })

  it('does not deliver a message the user cancelled while the agent was resuming', async () => {
    const h = createHarness()
    const { delivery } = await endedReply(h)
    const resume = h.messenger.findButton((b) => b.text === '🔁 Resume')
    h.host.reachable = false
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      h.engine.dispatch(h.messenger.press(resume.message, resume.button))
      await vi.advanceTimersByTimeAsync(0)
      expect(h.host.resumed).toHaveLength(1)
      h.engine.delivery.cancel(delivery.id)
      h.host.reachable = true
      await vi.advanceTimersByTimeAsync(3_000)
      await h.engine.settle()
    } finally {
      vi.useRealTimers()
    }
    expect(h.host.delivered).toEqual([])
    expect(h.store.getDelivery(delivery.id)?.status).toBe('cancelled')
  })
})

describe('new sessions while agents are live', () => {
  it('/new takes its files along', async () => {
    const h = createHarness()
    await twoProjects(h)
    await h.send(
      h.messenger.userMessage({
        threadId: h.threadOf('github:acme/blog'),
        text: '/new build this screen',
        attachments: [
          { fileId: 'photo-1', kind: 'photo', name: 'screen.png', mime: 'image/png', size: 1000 },
        ],
      }),
    )
    const start = h.messenger.findButton((b) => b.text === '🚀 Claude Code')
    await h.send(h.messenger.press(start.message, start.button))
    expect(h.host.delivered).toHaveLength(0)
    expect(h.host.launched).toHaveLength(1)
    expect(h.host.launched[0]!.prompt).toMatch(
      /^build this screen\n\nAttached files \(saved on this computer\):\n- .*screen\.png$/,
    )
  })

  it('sends a voice message to a new session instead of the only live agent', async () => {
    const transcriber = new HeldTranscriber('draw a new logo')
    transcriber.release()
    const h = createHarness({}, { transcriber })
    await twoProjects(h)
    const thread = h.threadOf('github:acme/blog')
    await h.send(h.messenger.userMessage({ threadId: thread, attachments: [voiceNote()] }))
    const fresh = h.messenger.findButton((b) => b.text === '🚀 New session')
    await h.send(h.messenger.press(fresh.message, fresh.button))
    // The transcript stays; the bot asks which agent to start in a message of its own.
    expect(fresh.message.markdown).toContain('draw a new logo')
    const start = h.messenger.findButton((b) => b.text === '🚀 Codex')
    expect(start.message.id).not.toBe(fresh.message.id)
    await h.send(h.messenger.press(start.message, start.button))
    expect(h.host.launched).toEqual([
      {
        projectId: 'github:acme/blog',
        agentType: 'codex',
        prompt: '(Telegram voice message, transcribed)\ndraw a new logo',
      },
    ])
    expect(h.host.delivered).toHaveLength(0)
  })
})
