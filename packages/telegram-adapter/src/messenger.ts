import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { autoRetry } from '@grammyjs/auto-retry'
import type {
  ButtonRows,
  DownloadedFile,
  InboundAttachment,
  Messenger,
  MessengerProbe,
  OutgoingFile,
  OutgoingText,
} from '@orcagram/core'
import { PartialSendError, REACTION } from '@orcagram/core'
import type { Logger } from '@orcagram/shared'
import { OrcagramError, shortId, withTimeout } from '@orcagram/shared'
import { Api, GrammyError, InputFile } from 'grammy'
import type { ForceReply, InlineKeyboardButton, InlineKeyboardMarkup, ReactionTypeEmoji } from 'grammy/types'
import { isNotModified, isParseError, toOrcagramError } from './errors.js'
import { renderChunks, splitHtml, TELEGRAM_CAPTION_LIMIT, TELEGRAM_TEXT_LIMIT } from './render.js'

/** The six colours Telegram allows for forum topic icons. */
export const TOPIC_COLORS = [0x6fb9f0, 0xffd67e, 0xcb86db, 0x8eee98, 0xff93b2, 0xfb6f5f] as const

/** Bot API getFile limit for downloads. */
const DOWNLOAD_LIMIT = 20 * 1024 * 1024
/** A download (at most 20 MB) that takes longer than this has stalled. */
const DOWNLOAD_TIMEOUT_MS = 120_000
const DEFAULT_API_ROOT = 'https://api.telegram.org'

/** Only the reactions Orcagram uses; each is in Telegram's allowed reaction list. */
const REACTIONS = new Set<string>(Object.values(REACTION))

function isReaction(emoji: string): emoji is ReactionTypeEmoji['emoji'] {
  return REACTIONS.has(emoji)
}

type ClientOptions = NonNullable<ConstructorParameters<typeof Api>[1]>

/**
 * grammY types its `signal` parameters with the `abort-controller` package; at runtime it accepts
 * any AbortSignal (it checks for `addEventListener` and listens for `abort`), so Node's own works.
 */
type GrammySignal = Parameters<Api['getUpdates']>[1]
export const grammySignal = (signal: AbortSignal): GrammySignal => signal as unknown as GrammySignal

/**
 * Node's own fetch for grammY, in place of its node-fetch 2 fallback (built on the deprecated
 * url.parse). grammY's Node build makes abort signals with the `abort-controller` polyfill, which
 * Node's fetch refuses, so each one is followed by a native signal. Uploads are streamed request
 * bodies, which Node's fetch takes in half-duplex mode.
 */
export function nativeFetch(url: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const signal = init.signal as (EventTarget & { aborted: boolean }) | null | undefined
  if (!signal || signal instanceof AbortSignal) return fetch(url, { duplex: 'half', ...init } as RequestInit)
  const native = new AbortController()
  if (signal.aborted) native.abort()
  else signal.addEventListener('abort', () => native.abort(), { once: true })
  return fetch(url, { duplex: 'half', ...init, signal: native.signal } as RequestInit)
}

export function createApi(token: string, apiRoot?: string): Api {
  const api = new Api(token, {
    ...(apiRoot ? { apiRoot } : {}),
    // grammY declares this option with node-fetch's types.
    fetch: nativeFetch as unknown as NonNullable<ClientOptions['fetch']>,
  })
  // Rate limits are waited out (up to 30 s); network failures are reported to the caller at once,
  // which has its own policy (the poller backs off, a notify returns an error to the agent).
  api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30, rethrowHttpErrors: true }))
  return api
}

function keyboard(rows: ButtonRows | undefined): InlineKeyboardMarkup | undefined {
  if (!rows || rows.length === 0) return undefined
  return {
    inline_keyboard: rows.map((row) =>
      row.map((b): InlineKeyboardButton => {
        if (b.url) return { text: b.text, url: b.url }
        if (!b.data || Buffer.byteLength(b.data) > 64) {
          throw new OrcagramError(
            'invalid_request',
            `Button "${b.text}" needs callback data of at most 64 bytes`,
          )
        }
        return { text: b.text, callback_data: b.data }
      }),
    ),
  }
}

function htmlToPlain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

/** A file name that is safe on disk: no directories, no control characters, bounded length. */
export function safeFileName(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'))
  const cleaned = base
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\p{L}\p{N}._\-()[\] ]+/gu, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim()
  const ext = path.extname(cleaned).slice(0, 16)
  const stem = cleaned.slice(0, cleaned.length - ext.length).slice(0, 100)
  return `${stem || 'file'}${ext}`
}

export interface TelegramMessengerOptions {
  api: Api
  chatId: string
  logger: Logger
  /** Upper bound for one attachment download (default 2 minutes). */
  downloadTimeoutMs?: number
}

/** The forum group as a Messenger: topics are threads, General is thread `null`. */
export class TelegramMessenger implements Messenger {
  readonly kind = 'telegram'
  readonly textLimit = TELEGRAM_TEXT_LIMIT
  private readonly api: Api
  private readonly chatId: string
  private readonly logger: Logger
  private readonly downloadTimeoutMs: number

  constructor(options: TelegramMessengerOptions) {
    this.api = options.api
    this.chatId = options.chatId
    this.logger = options.logger
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS
  }

  async probe(): Promise<MessengerProbe> {
    try {
      const me = await this.api.getMe()
      const chat = await this.api.getChat(this.chatId)
      const member = await this.api.getChatMember(this.chatId, me.id)
      const admin = member.status === 'administrator' ? member : null
      return {
        connected: true,
        botUsername: me.username ?? null,
        botId: String(me.id),
        spaceTitle: 'title' in chat ? (chat.title ?? null) : null,
        isForum: chat.type === 'supergroup' && chat.is_forum === true,
        canManageThreads: member.status === 'creator' || admin?.can_manage_topics === true,
        canPin: member.status === 'creator' || admin?.can_pin_messages === true,
        canDeleteMessages: member.status === 'creator' || admin?.can_delete_messages === true,
        error: null,
      }
    } catch (err) {
      return {
        connected: false,
        botUsername: null,
        botId: null,
        spaceTitle: null,
        isForum: false,
        canManageThreads: false,
        canPin: false,
        canDeleteMessages: false,
        error: toOrcagramError(err, 'probe').message,
      }
    }
  }

  private replyMarkup(message: OutgoingText): InlineKeyboardMarkup | ForceReply | undefined {
    const inline = keyboard(message.buttons)
    if (inline) return inline
    if (message.forceReply) return { force_reply: true, selective: true }
    return undefined
  }

  async sendText(threadId: number | null, message: OutgoingText): Promise<number[]> {
    const chunks = renderChunks(message.markdown)
    if (chunks.length === 0) throw new OrcagramError('invalid_request', 'Refusing to send an empty message')
    const ids: number[] = []
    for (let i = message.resumeAfter ?? 0; i < chunks.length; i++) {
      const first = i === 0
      const last = i === chunks.length - 1
      const other = {
        message_thread_id: threadId ?? undefined,
        // Only the first part of a long message makes a sound.
        disable_notification: (message.silent ?? false) || !first,
        link_preview_options: { is_disabled: message.disablePreview ?? true },
        reply_parameters:
          first && message.replyTo !== undefined
            ? { message_id: message.replyTo, allow_sending_without_reply: true }
            : undefined,
        reply_markup: last ? this.replyMarkup(message) : undefined,
      }
      try {
        ids.push(await this.sendPart(chunks[i]!, other))
      } catch (err) {
        // Parts already out stay out: the caller learns which, to go on from there.
        const failure = toOrcagramError(err, 'sendMessage')
        throw ids.length > 0 ? new PartialSendError(failure, ids) : failure
      }
    }
    return ids
  }

  /** One part of a text, as HTML, or as plain text when Telegram rejects the markup. */
  private async sendPart(html: string, other: Parameters<Api['sendMessage']>[2]): Promise<number> {
    try {
      return (await this.api.sendMessage(this.chatId, html, { ...other, parse_mode: 'HTML' })).message_id
    } catch (err) {
      if (!isParseError(err)) throw toOrcagramError(err, 'sendMessage')
      this.logger.warn('Telegram rejected the markup; sending plain text', { err })
      try {
        return (await this.api.sendMessage(this.chatId, htmlToPlain(html), other)).message_id
      } catch (plainErr) {
        throw toOrcagramError(plainErr, 'sendMessage')
      }
    }
  }

  async sendFile(threadId: number | null, file: OutgoingFile): Promise<number> {
    const caption = file.captionMarkdown
      ? splitHtml(renderChunks(file.captionMarkdown)[0] ?? '', TELEGRAM_CAPTION_LIMIT)[0]
      : undefined
    const other = {
      message_thread_id: threadId ?? undefined,
      disable_notification: file.silent ?? false,
      caption,
      parse_mode: caption ? ('HTML' as const) : undefined,
      reply_parameters:
        file.replyTo !== undefined
          ? { message_id: file.replyTo, allow_sending_without_reply: true }
          : undefined,
      reply_markup: keyboard(file.buttons),
    }
    const input = () => new InputFile(file.data, file.name)
    try {
      if (file.kind === 'photo') {
        try {
          return (await this.api.sendPhoto(this.chatId, input(), other)).message_id
        } catch (err) {
          // Very tall screenshots and large images are rejected as photos but fine as documents.
          if (!(err instanceof GrammyError) || err.error_code !== 400) throw err
          this.logger.info('photo rejected by Telegram; sending as a document', { reason: err.description })
        }
      }
      if (file.kind === 'video') return (await this.api.sendVideo(this.chatId, input(), other)).message_id
      return (await this.api.sendDocument(this.chatId, input(), other)).message_id
    } catch (err) {
      throw toOrcagramError(err, 'sendFile')
    }
  }

  async editText(messageId: number, message: OutgoingText): Promise<void> {
    const html = renderChunks(message.markdown)[0] ?? ''
    try {
      await this.api.editMessageText(this.chatId, messageId, html, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: message.disablePreview ?? true },
        reply_markup: keyboard(message.buttons),
      })
    } catch (err) {
      if (isNotModified(err)) return
      if (isParseError(err)) {
        await this.api
          .editMessageText(this.chatId, messageId, htmlToPlain(html), {
            reply_markup: keyboard(message.buttons),
          })
          .catch((plainErr) => {
            if (!isNotModified(plainErr)) throw toOrcagramError(plainErr, 'editMessageText')
          })
        return
      }
      throw toOrcagramError(err, 'editMessageText')
    }
  }

  async setButtons(messageId: number, buttons: ButtonRows | null): Promise<void> {
    try {
      await this.api.editMessageReplyMarkup(this.chatId, messageId, {
        reply_markup: keyboard(buttons ?? undefined) ?? { inline_keyboard: [] },
      })
    } catch (err) {
      if (isNotModified(err)) return
      throw toOrcagramError(err, 'editMessageReplyMarkup')
    }
  }

  async deleteMessage(messageId: number): Promise<void> {
    try {
      await this.api.deleteMessage(this.chatId, messageId)
    } catch (err) {
      throw toOrcagramError(err, 'deleteMessage')
    }
  }

  async react(messageId: number, emoji: string | null): Promise<void> {
    if (emoji !== null && !isReaction(emoji)) {
      throw new OrcagramError('invalid_request', `Unsupported reaction ${emoji}`)
    }
    try {
      await this.api.setMessageReaction(this.chatId, messageId, emoji ? [{ type: 'emoji', emoji }] : [])
    } catch (err) {
      throw toOrcagramError(err, 'setMessageReaction')
    }
  }

  async pin(messageId: number): Promise<void> {
    try {
      await this.api.pinChatMessage(this.chatId, messageId, { disable_notification: true })
    } catch (err) {
      throw toOrcagramError(err, 'pinChatMessage')
    }
  }

  async createThread(title: string, seed: number): Promise<number> {
    try {
      const topic = await this.api.createForumTopic(this.chatId, title, {
        icon_color: TOPIC_COLORS[Math.abs(seed) % TOPIC_COLORS.length]!,
      })
      return topic.message_thread_id
    } catch (err) {
      throw toOrcagramError(err, 'createForumTopic')
    }
  }

  async renameThread(threadId: number, title: string): Promise<void> {
    try {
      await this.api.editForumTopic(this.chatId, threadId, { name: title })
    } catch (err) {
      if (err instanceof GrammyError && /TOPIC_NOT_MODIFIED/i.test(err.description)) return
      throw toOrcagramError(err, 'editForumTopic')
    }
  }

  async answerAction(actionId: string, text?: string, alert?: boolean): Promise<void> {
    try {
      await this.api.answerCallbackQuery(actionId, { text, show_alert: alert })
    } catch (err) {
      throw toOrcagramError(err, 'answerCallbackQuery')
    }
  }

  /**
   * Saves an attachment under `destDir`. The whole download is bounded by a timeout and by the
   * caller's `signal` (the engine stopping), so a stalled connection cannot hold up the topic it
   * belongs to; on any failure the partly written file is removed.
   */
  async download(
    attachment: InboundAttachment,
    destDir: string,
    signal?: AbortSignal,
  ): Promise<DownloadedFile> {
    if (attachment.size !== null && attachment.size > DOWNLOAD_LIMIT) {
      throw new OrcagramError('too_large', 'Telegram bots can download files up to 20 MB')
    }
    const abort = withTimeout(signal, this.downloadTimeoutMs)
    let filePath: string | undefined
    try {
      filePath = (await this.api.getFile(attachment.fileId, grammySignal(abort))).file_path
    } catch (err) {
      throw this.downloadError(err, abort, 'getFile')
    }
    if (!filePath) throw new OrcagramError('messenger_error', 'Telegram returned no file path')
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
    const name = safeFileName(attachment.name ?? path.basename(filePath))
    const target = path.join(
      destDir,
      `${new Date().toISOString().slice(11, 19).replace(/:/g, '')}-${shortId(4)}-${name}`,
    )
    const root = this.api.options?.apiRoot ?? DEFAULT_API_ROOT
    let created = false
    try {
      const response = await fetch(`${root}/file/bot${this.api.token}/${filePath}`, { signal: abort })
      if (!response.ok || !response.body) {
        // Release the connection instead of leaving an unread body to the garbage collector.
        await response.body?.cancel()
        throw new OrcagramError('messenger_error', `File download failed (HTTP ${response.status})`)
      }
      const file = fs.createWriteStream(target, { mode: 0o600, flags: 'wx' })
      file.once('open', () => {
        created = true
      })
      await pipeline(Readable.fromWeb(response.body), file, { signal: abort })
    } catch (err) {
      if (created) fs.rmSync(target, { force: true })
      throw this.downloadError(err, abort, 'download')
    }
    return { path: target, size: fs.statSync(target).size, name, mime: attachment.mime }
  }

  private downloadError(err: unknown, abort: AbortSignal, operation: string): OrcagramError {
    const timedOut = abort.aborted && (abort.reason as Error | undefined)?.name === 'TimeoutError'
    if (timedOut && !(err instanceof OrcagramError))
      return new OrcagramError('timeout', `The file download took longer than ${this.downloadTimeoutMs} ms`)
    return toOrcagramError(err, operation)
  }

  private internalChatId(): string | null {
    return this.chatId.startsWith('-100') ? this.chatId.slice(4) : null
  }

  messageLink(messageId: number, threadId: number | null): string | null {
    const id = this.internalChatId()
    if (!id) return null
    return threadId === null
      ? `https://t.me/c/${id}/${messageId}`
      : `https://t.me/c/${id}/${threadId}/${messageId}`
  }

  threadLink(threadId: number | null): string | null {
    const id = this.internalChatId()
    if (!id || threadId === null) return null
    return `https://t.me/c/${id}/${threadId}`
  }
}
