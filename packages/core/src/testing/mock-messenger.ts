import fs from 'node:fs'
import path from 'node:path'
import { OrcagramError } from '@orcagram/shared'
import type {
  Button,
  ButtonRows,
  DownloadedFile,
  InboundAction,
  InboundAttachment,
  InboundMessage,
  Messenger,
  MessengerProbe,
  OutgoingFile,
  OutgoingText,
} from '../ports/messenger.js'
import { PartialSendError } from '../ports/messenger.js'

export interface SentMessage {
  id: number
  threadId: number | null
  markdown: string
  buttons: ButtonRows
  silent: boolean
  replyTo: number | null
  file: OutgoingFile | null
  deleted: boolean
  pinned: boolean
  reactions: string[]
  edits: number
}

export interface MockThread {
  id: number
  title: string
  seed: number
  deleted: boolean
}

/** In-memory forum group. Records everything the bot does and builds the user's updates. */
export class MockMessenger implements Messenger {
  readonly kind = 'mock'
  /** Longer text is split into several messages, the buttons on the last, as Telegram's adapter does. */
  textLimit = 4096
  readonly chatId = '-1001000000000'
  readonly ownerId = '100'
  readonly messages = new Map<number, SentMessage>()
  readonly threads = new Map<number, MockThread>()
  readonly answered: Array<{ actionId: string; text?: string; alert?: boolean }> = []
  /** Reactions the bot put on the user's messages. */
  readonly reactions = new Map<number, string | null>()
  private nextMessageId = 1000
  private nextThreadId = 10
  private nextUpdateId = 1

  async probe(): Promise<MessengerProbe> {
    return {
      connected: true,
      botUsername: 'orcagram_test_bot',
      botId: '42',
      spaceTitle: 'Test group',
      isForum: true,
      canManageThreads: true,
      canPin: true,
      canDeleteMessages: true,
      error: null,
    }
  }

  private checkThread(threadId: number | null): void {
    if (threadId !== null && (!this.threads.has(threadId) || this.threads.get(threadId)!.deleted)) {
      throw new OrcagramError('not_found', `Topic ${threadId} not found`)
    }
  }

  private record(threadId: number | null, partial: Partial<SentMessage>): number {
    const id = this.nextMessageId++
    this.messages.set(id, {
      id,
      threadId,
      markdown: '',
      buttons: [],
      silent: false,
      replyTo: null,
      file: null,
      deleted: false,
      pinned: false,
      reactions: [],
      edits: 0,
      ...partial,
    })
    return id
  }

  /** Makes the next sendText fail once it has posted this many parts, as Telegram can mid-way. */
  failTextAfterParts: number | null = null

  async sendText(threadId: number | null, message: OutgoingText): Promise<number[]> {
    this.checkThread(threadId)
    const parts: string[] = []
    for (let i = 0; i < Math.max(1, message.markdown.length); i += this.textLimit)
      parts.push(message.markdown.slice(i, i + this.textLimit))
    const ids: number[] = []
    for (let i = message.resumeAfter ?? 0; i < parts.length; i++) {
      if (this.failTextAfterParts === ids.length) {
        this.failTextAfterParts = null
        const failure = new OrcagramError('messenger_error', 'mock: Telegram failed mid-way')
        throw ids.length > 0 ? new PartialSendError(failure, ids) : failure
      }
      ids.push(
        this.record(threadId, {
          markdown: parts[i]!,
          buttons: i === parts.length - 1 ? (message.buttons ?? []) : [],
          silent: message.silent ?? false,
          replyTo: message.replyTo ?? null,
        }),
      )
    }
    return ids
  }

  private uploadGate: Promise<void> | null = null
  /** Uploads waiting on `holdUploads`. */
  uploading = 0
  /** Makes the next uploads fail, as a Telegram error would. */
  failUploads = false

  /** Makes sendFile wait until the returned function is called (to stage races). */
  holdUploads(): () => void {
    let release!: () => void
    this.uploadGate = new Promise<void>((resolve) => {
      release = resolve
    })
    return () => {
      this.uploadGate = null
      release()
    }
  }

  async sendFile(threadId: number | null, file: OutgoingFile): Promise<number> {
    if (this.uploadGate) {
      this.uploading++
      try {
        await this.uploadGate
      } finally {
        this.uploading--
      }
    }
    if (this.failUploads) throw new OrcagramError('messenger_error', 'mock: upload failed')
    this.checkThread(threadId)
    return this.record(threadId, {
      markdown: file.captionMarkdown ?? '',
      buttons: file.buttons ?? [],
      silent: file.silent ?? false,
      replyTo: file.replyTo ?? null,
      file,
    })
  }

  private get(messageId: number): SentMessage {
    const m = this.messages.get(messageId)
    if (!m || m.deleted) throw new OrcagramError('not_found', `Message ${messageId} not found`)
    return m
  }

  async editText(messageId: number, message: OutgoingText): Promise<void> {
    const m = this.get(messageId)
    m.markdown = message.markdown
    m.buttons = message.buttons ?? []
    m.edits++
  }

  async setButtons(messageId: number, buttons: ButtonRows | null): Promise<void> {
    this.get(messageId).buttons = buttons ?? []
  }

  async deleteMessage(messageId: number): Promise<void> {
    this.get(messageId).deleted = true
  }

  async react(messageId: number, emoji: string | null): Promise<void> {
    this.reactions.set(messageId, emoji)
  }

  async pin(messageId: number): Promise<void> {
    this.get(messageId).pinned = true
  }

  /** Flood control: after `max` topics, creating one fails as Telegram's 429 would. */
  threadLimit: { max: number; retryAfterSec: number } | null = null
  /** createThread calls refused by `threadLimit`. */
  refusedThreads = 0

  async createThread(title: string, seed: number): Promise<number> {
    if (this.threadLimit && this.threads.size >= this.threadLimit.max) {
      this.refusedThreads++
      throw new OrcagramError(
        'rate_limited',
        `Telegram: Too Many Requests: retry after ${this.threadLimit.retryAfterSec}`,
        {
          retryAfter: this.threadLimit.retryAfterSec,
        },
      )
    }
    const id = this.nextThreadId++
    this.threads.set(id, { id, title, seed, deleted: false })
    return id
  }

  async renameThread(threadId: number, title: string): Promise<void> {
    this.checkThread(threadId)
    this.threads.get(threadId)!.title = title
  }

  async answerAction(actionId: string, text?: string, alert?: boolean): Promise<void> {
    this.answered.push({ actionId, text, alert })
  }

  /** File ids whose download fails, with the error Telegram would give. */
  readonly failDownloads = new Map<string, string>()

  async download(
    attachment: InboundAttachment,
    destDir: string,
    signal?: AbortSignal,
  ): Promise<DownloadedFile> {
    signal?.throwIfAborted()
    const failure = this.failDownloads.get(attachment.fileId)
    if (failure !== undefined) throw new OrcagramError('messenger_error', failure)
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
    const name = attachment.name ?? `${attachment.kind}-${attachment.fileId}`
    const file = path.join(destDir, name)
    const content = `mock content of ${attachment.fileId}`
    fs.writeFileSync(file, content, { mode: 0o600 })
    return { path: file, size: content.length, name, mime: attachment.mime }
  }

  messageLink(messageId: number, threadId: number | null): string | null {
    return threadId === null
      ? `https://t.me/c/1000000000/${messageId}`
      : `https://t.me/c/1000000000/${threadId}/${messageId}`
  }

  threadLink(threadId: number | null): string | null {
    return threadId === null ? null : `https://t.me/c/1000000000/${threadId}`
  }

  // ── test helpers ─────────────────────────────────────────────────────────────────────────

  /** Messages the bot sent (not deleted), oldest first, optionally in one thread. */
  sent(threadId?: number | null): SentMessage[] {
    return [...this.messages.values()].filter(
      (m) => !m.deleted && (threadId === undefined || m.threadId === threadId),
    )
  }

  last(threadId?: number | null): SentMessage {
    const list = this.sent(threadId)
    const m = list[list.length - 1]
    if (!m) throw new Error('mock: no messages sent')
    return m
  }

  findButton(
    predicate: (b: Button) => boolean,
    messageId?: number,
  ): { message: SentMessage; button: Button } {
    const pool = messageId !== undefined ? [this.get(messageId)] : this.sent().reverse()
    for (const message of pool) {
      for (const row of message.buttons)
        for (const button of row) if (predicate(button)) return { message, button }
    }
    throw new Error('mock: button not found')
  }

  deleteThread(threadId: number): void {
    const t = this.threads.get(threadId)
    if (t) t.deleted = true
  }

  userMessage(input: {
    text?: string
    threadId?: number | null
    replyTo?: number | null
    fromId?: string
    chatId?: string
    attachments?: InboundAttachment[]
    isBot?: boolean
  }): InboundMessage {
    const messageId = this.nextMessageId++
    return {
      kind: 'message',
      updateId: this.nextUpdateId++,
      chatId: input.chatId ?? this.chatId,
      threadId: input.threadId ?? null,
      from: { id: input.fromId ?? this.ownerId, isBot: input.isBot ?? false, name: 'Owner' },
      messageId,
      text: input.text ?? '',
      replyToMessageId: input.replyTo ?? null,
      replyToText: null,
      attachments: input.attachments ?? [],
      date: Math.floor(Date.now() / 1000),
      chatType: 'supergroup',
    }
  }

  press(message: SentMessage, button: Button, fromId?: string): InboundAction {
    if (!button.data) throw new Error('mock: URL buttons cannot be pressed')
    return {
      kind: 'action',
      updateId: this.nextUpdateId++,
      chatId: this.chatId,
      threadId: message.threadId,
      from: { id: fromId ?? this.ownerId, isBot: false },
      actionId: `cb-${this.nextUpdateId}`,
      messageId: message.id,
      replyToMessageId: message.replyTo,
      data: button.data,
    }
  }
}
