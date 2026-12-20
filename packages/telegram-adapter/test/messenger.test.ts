import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { type InboundEvent, PartialSendError } from '@orcagram/core'
import { createLogger, MemorySink, sleep } from '@orcagram/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApi, TelegramMessenger, TOPIC_COLORS } from '../src/messenger.js'
import { TelegramPoller } from '../src/poller.js'
import { FakeBotApi } from './fake-bot-api.js'

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await sleep(10)
  }
}

const CHAT = '-1001234567890'

describe('TelegramMessenger over the Bot API', () => {
  let fake: FakeBotApi
  let messenger: TelegramMessenger
  let logs: MemorySink

  beforeEach(async () => {
    fake = new FakeBotApi()
    await fake.start()
    logs = new MemorySink()
    messenger = new TelegramMessenger({
      api: createApi(fake.token, fake.url),
      chatId: CHAT,
      logger: createLogger({ level: 'debug', sinks: [logs] }),
    })
  })

  afterEach(async () => {
    await fake.stop()
  })

  it('sends HTML into a topic, as a reply, with buttons', async () => {
    const [id] = await messenger.sendText(7, {
      markdown: '*hi* <you>',
      replyTo: 42,
      buttons: [[{ text: 'Yes', data: 'a:1' }]],
      silent: true,
    })
    expect(id).toBe(500)
    expect(fake.callsTo('sendMessage')[0]!.body).toEqual({
      chat_id: CHAT,
      text: '<i>hi</i> &lt;you&gt;',
      parse_mode: 'HTML',
      message_thread_id: 7,
      disable_notification: true,
      link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: 42, allow_sending_without_reply: true },
      reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'a:1' }]] },
    })
  })

  it('splits long messages: one sound, buttons on the last part', async () => {
    const ids = await messenger.sendText(null, {
      markdown: `${'a '.repeat(1500)}\n\n${'b '.repeat(1500)}`,
      buttons: [[{ text: 'Ok', data: 'a:2' }]],
    })
    expect(ids).toHaveLength(2)
    const [first, second] = fake.callsTo('sendMessage')
    expect(first!.body.disable_notification).toBe(false)
    expect(second!.body.disable_notification).toBe(true)
    expect(first!.body.reply_markup).toBeUndefined()
    expect(second!.body.reply_markup).toBeDefined()
    expect(first!.body.message_thread_id).toBeUndefined()
  })

  it('falls back to plain text when Telegram rejects the markup', async () => {
    fake.on('sendMessage', (body, n) =>
      n === 1
        ? { ok: false, error_code: 400, description: "Bad Request: can't parse entities: unexpected end tag" }
        : { ok: true, result: { message_id: 9, date: 1, chat: { id: body.chat_id, type: 'supergroup' } } },
    )
    const ids = await messenger.sendText(null, { markdown: 'x < y & *z*' })
    expect(ids).toEqual([9])
    const retry = fake.callsTo('sendMessage')[1]!.body
    expect(retry.parse_mode).toBeUndefined()
    expect(retry.text).toBe('x < y & z')
  })

  it('treats "not modified" edits as success and missing messages as not_found', async () => {
    fake.on('editMessageText', (_b, n) =>
      n === 1
        ? { ok: false, error_code: 400, description: 'Bad Request: message is not modified' }
        : { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' },
    )
    await expect(messenger.editText(5, { markdown: 'same' })).resolves.toBeUndefined()
    await expect(messenger.editText(5, { markdown: 'gone' })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('reports deleted topics as not_found', async () => {
    fake.on('sendMessage', () => ({
      ok: false,
      error_code: 400,
      description: 'Bad Request: message thread not found',
    }))
    await expect(messenger.sendText(99, { markdown: 'x' })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('creates topics with an allowed icon colour', async () => {
    const id = await messenger.createThread('🛍 shop', 7)
    expect(id).toBeGreaterThan(0)
    const body = fake.callsTo('createForumTopic')[0]!.body
    expect(body.name).toBe('🛍 shop')
    expect(TOPIC_COLORS).toContain(body.icon_color)
  })

  it('only uses reactions Telegram allows', async () => {
    await messenger.react(5, '👍')
    expect(fake.callsTo('setMessageReaction')[0]!.body.reaction).toEqual([{ type: 'emoji', emoji: '👍' }])
    await expect(messenger.react(5, '🦖')).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('downloads attachments into a private folder with a safe name', async () => {
    fake.on('getFile', () => ({
      ok: true,
      result: { file_id: 'f', file_unique_id: 'u', file_path: 'documents/file_1.txt' },
    }))
    fake.files.set('documents/file_1.txt', Buffer.from('content'))
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'og-dl-')), 'inbox')
    const saved = await messenger.download(
      { fileId: 'f', kind: 'document', name: '../../secret plan.txt', mime: 'text/plain', size: 7 },
      dir,
    )
    expect(path.dirname(saved.path)).toBe(dir)
    expect(path.basename(saved.path)).toMatch(/^\d{6}-\w{4}-secret plan\.txt$/)
    expect(fs.readFileSync(saved.path, 'utf8')).toBe('content')
    expect(fs.statSync(saved.path).mode & 0o777).toBe(0o600)
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  })

  describe('a download that does not complete', () => {
    let dir: string
    const attachment = { fileId: 'f', kind: 'document' as const, name: 'big.bin', mime: null, size: null }

    beforeEach(() => {
      dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'og-dl-')), 'inbox')
      fake.on('getFile', () => ({
        ok: true,
        result: { file_id: 'f', file_unique_id: 'u', file_path: 'documents/big.bin' },
      }))
    })

    /** Sends the headers and part of the body, then never finishes; resolves when the client hangs up. */
    function stallAfterHalf(status = 200): Promise<void> {
      return new Promise((resolve) => {
        fake.fileHandlers.set('documents/big.bin', (_req, res) => {
          res.writeHead(status, { 'content-length': '2048' })
          res.write(Buffer.alloc(1024, 1))
          res.once('close', () => resolve())
        })
      })
    }

    it('gives up after its timeout and leaves no partial file behind', async () => {
      const hungUp = stallAfterHalf()
      const slow = new TelegramMessenger({
        api: createApi(fake.token, fake.url),
        chatId: CHAT,
        logger: createLogger({ sinks: [] }),
        downloadTimeoutMs: 300,
      })
      await expect(slow.download(attachment, dir)).rejects.toMatchObject({ code: 'timeout' })
      await hungUp
      expect(fs.readdirSync(dir)).toEqual([])
    })

    it('stops when the caller aborts and removes the partial file', async () => {
      const hungUp = stallAfterHalf()
      const controller = new AbortController()
      const pending = messenger.download(attachment, dir, controller.signal)
      await until(() => fs.existsSync(dir) && fs.readdirSync(dir).length === 1)
      controller.abort()
      await expect(pending).rejects.toBeDefined()
      await hungUp
      expect(fs.readdirSync(dir)).toEqual([])
    })

    it('releases the connection of a failed response instead of leaving its body unread', async () => {
      const hungUp = stallAfterHalf(500)
      await expect(messenger.download(attachment, dir)).rejects.toMatchObject({
        code: 'messenger_error',
        message: expect.stringContaining('HTTP 500'),
      })
      // Without cancelling the body, the server would keep waiting for the client to read it.
      await hungUp
      expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([])
    })
  })

  it('sends a too-tall screenshot as a document when the photo is rejected', async () => {
    fake.on('sendPhoto', () => ({
      ok: false,
      error_code: 400,
      description: 'Bad Request: PHOTO_INVALID_DIMENSIONS',
    }))
    const id = await messenger.sendFile(7, { data: Buffer.alloc(100), name: 'shot.png', kind: 'photo' })
    expect(id).toBeGreaterThan(0)
    expect(fake.callsTo('sendDocument')).toHaveLength(1)
  })

  it('uploads the bytes it is given, never reading a path', async () => {
    await messenger.sendFile(7, {
      data: Buffer.from('checked-content-42'),
      name: 'notes.txt',
      kind: 'document',
    })
    const [upload] = fake.callsTo('sendDocument')
    expect(upload!.multipart).toBe(true)
    expect(upload!.raw).toContain('checked-content-42')
    expect(upload!.raw).toContain('filename=notes.txt')
  })

  it('reports the parts already posted when a long message fails part-way, and goes on from there', async () => {
    const markdown = `${'a '.repeat(1500)}\n\n${'b '.repeat(1500)}\n\n${'c '.repeat(1500)}`
    fake.on('sendMessage', (body, n) =>
      n === 2
        ? { ok: false, error_code: 400, description: 'Bad Request: message thread not found' }
        : {
            ok: true,
            result: { message_id: 600 + n, date: 1, chat: { id: body.chat_id, type: 'supergroup' } },
          },
    )
    const err = await messenger.sendText(7, { markdown }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PartialSendError)
    expect(err).toMatchObject({ code: 'not_found', postedIds: [601] })

    const rest = await messenger.sendText(7, { markdown, resumeAfter: 1 })
    expect(rest).toEqual([603, 604])
    const texts = fake.callsTo('sendMessage').map((c) => String(c.body.text).trim()[0])
    expect(texts).toEqual(['a', 'b', 'b', 'c'])
  })

  it('builds t.me links for supergroup topics', () => {
    expect(messenger.messageLink(10, 7)).toBe('https://t.me/c/1234567890/7/10')
    expect(messenger.threadLink(7)).toBe('https://t.me/c/1234567890/7')
    expect(messenger.messageLink(10, null)).toBe('https://t.me/c/1234567890/10')
  })

  it('never writes the token into logs', async () => {
    fake.on('sendMessage', () => ({
      ok: false,
      error_code: 400,
      description: "Bad Request: can't parse entities",
    }))
    await expect(messenger.sendText(null, { markdown: 'x' })).rejects.toBeDefined()
    expect(JSON.stringify(logs.records)).not.toContain(fake.token.split(':')[1])
  })
})

describe('TelegramPoller', () => {
  let fake: FakeBotApi
  beforeEach(async () => {
    fake = new FakeBotApi()
    await fake.start()
  })
  afterEach(async () => {
    await fake.stop()
  })

  it('delivers updates in order and persists the offset', async () => {
    fake.on('getUpdates', async (body, n) => {
      if (n === 1) {
        return {
          ok: true,
          result: [
            {
              update_id: 10,
              message: { message_id: 1, date: 1, chat: { id: -1001, type: 'supergroup' }, text: 'one' },
            },
            {
              update_id: 11,
              message: { message_id: 2, date: 1, chat: { id: -1001, type: 'supergroup' }, text: 'two' },
            },
          ],
        }
      }
      expect(body.offset).toBe(12)
      await sleep(30)
      return { ok: true, result: [] }
    })
    const events: InboundEvent[] = []
    let saved: number | null = null
    const poller = new TelegramPoller({
      api: createApi(fake.token, fake.url),
      logger: createLogger({ sinks: [] }),
      loadOffset: () => null,
      saveOffset: (o) => {
        saved = o
      },
      onEvent: (e) => events.push(e),
      timeoutSec: 25,
    })
    expect(poller.state).toBe('stopped')
    poller.start()
    expect(poller.state).toBe('starting')
    await sleep(150)
    expect(poller.state).toBe('running')
    await poller.stop()
    expect(events.map((e) => (e.kind === 'message' ? e.text : e.kind))).toEqual(['one', 'two'])
    expect(saved).toBe(12)
    // The first request returns at once (state known right away); later ones long-poll.
    const [first, ...rest] = fake.callsTo('getUpdates').map((c) => c.body.timeout)
    expect(first).toBe(0)
    expect(rest.length).toBeGreaterThan(0)
    expect(new Set(rest)).toEqual(new Set([25]))
    expect(fake.callsTo('getUpdates')[0]!.body.allowed_updates).toEqual([
      'message',
      'callback_query',
      'my_chat_member',
    ])
  })

  it('keeps an update whose handling failed for redelivery instead of confirming it', async () => {
    const message = (id: number, text: string) => ({
      update_id: id,
      message: { message_id: id, date: 1, chat: { id: -1001, type: 'supergroup' }, text },
    })
    const offsets: unknown[] = []
    fake.on('getUpdates', async (body) => {
      offsets.push(body.offset)
      const offset = Number(body.offset ?? 0)
      const pending = [message(10, 'one'), message(11, 'two')].filter((u) => u.update_id >= offset)
      if (pending.length === 0) await sleep(30)
      return { ok: true, result: pending }
    })
    const handled: string[] = []
    let failOnce = true
    let saved: number | null = null
    const poller = new TelegramPoller({
      api: createApi(fake.token, fake.url),
      logger: createLogger({ sinks: [] }),
      loadOffset: () => null,
      saveOffset: (o) => {
        saved = o
      },
      onEvent: (e) => {
        const text = e.kind === 'message' ? e.text : e.kind
        // Recording the update fails once (for example the database is briefly unavailable).
        if (text === 'two' && failOnce) {
          failOnce = false
          throw new Error('disk I/O error')
        }
        handled.push(text)
      },
      timeoutSec: 1,
    })
    poller.start()
    await until(() => handled.includes('two'), 10_000)
    await poller.stop()
    expect(handled).toEqual(['one', 'two'])
    // The retry asked from update 11 again: update 10 was confirmed, update 11 was not.
    expect(offsets.slice(0, 2)).toEqual([undefined, 11])
    expect(saved).toBe(12)
  })

  it('reports a conflict instead of fighting another consumer', async () => {
    fake.on('getUpdates', () => ({
      ok: false,
      error_code: 409,
      description:
        'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running',
    }))
    const states: string[] = []
    const poller = new TelegramPoller({
      api: createApi(fake.token, fake.url),
      logger: createLogger({ sinks: [] }),
      loadOffset: () => 5,
      saveOffset: () => undefined,
      onEvent: () => undefined,
      onStateChange: (s) => states.push(s),
      timeoutSec: 0,
    })
    poller.start()
    await sleep(100)
    expect(poller.state).toBe('conflict')
    expect(poller.lastError).toContain('Conflict')
    await poller.stop()
    expect(fake.callsTo('getUpdates')).toHaveLength(1)
    expect(states).toEqual(['starting', 'conflict', 'stopped'])
  })
})
