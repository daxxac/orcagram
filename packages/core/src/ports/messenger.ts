import { OrcagramError } from '@orcagram/shared'

/**
 * Messenger — the chat surface the user holds in their hand (Telegram today). One "space"
 * (a forum group) with one "thread" (topic) per project; thread `null` is the General thread.
 * Content is CommonMark; the adapter renders it to the platform's markup.
 */

export interface Button {
  text: string
  /** Opaque callback payload (≤ 64 bytes on Telegram). */
  data?: string
  url?: string
}

export type ButtonRows = Button[][]

export interface OutgoingText {
  markdown: string
  buttons?: ButtonRows
  silent?: boolean
  replyTo?: number
  /** Ask the client to show a reply box addressed to this message (Telegram ForceReply). */
  forceReply?: boolean
  disablePreview?: boolean
  /**
   * How many leading parts of this (long) text an earlier, interrupted send already posted (see
   * `PartialSendError`): only the rest goes out. The same text always splits the same way.
   */
  resumeAfter?: number
}

/**
 * A long text that was split and failed part-way: `postedIds` are the parts that did go out, in
 * order. The code and message are those of the failure.
 */
export class PartialSendError extends OrcagramError {
  constructor(
    cause: OrcagramError,
    readonly postedIds: number[],
  ) {
    super(cause.code, cause.message, { ...cause.details, postedIds }, { cause })
    this.name = 'PartialSendError'
  }
}

export interface OutgoingFile {
  /**
   * The file's content, read once by the caller from the file it checked: the messenger never
   * reopens a path, so the file cannot be swapped between the check and the upload.
   */
  data: Buffer
  name: string
  kind: 'photo' | 'document' | 'video'
  captionMarkdown?: string
  buttons?: ButtonRows
  silent?: boolean
  replyTo?: number
}

export interface Sender {
  id: string
  isBot: boolean
  username?: string
  name?: string
}

export interface InboundAttachment {
  fileId: string
  kind: 'photo' | 'document' | 'video' | 'voice' | 'audio'
  name: string | null
  mime: string | null
  size: number | null
  durationSec?: number
}

interface InboundBase {
  updateId: number
  chatId: string
  /** Forum topic id; `null` for the General topic or a private chat. */
  threadId: number | null
  from: Sender
}

export interface InboundMessage extends InboundBase {
  kind: 'message'
  messageId: number
  text: string
  /** Message this one replies to, excluding the implicit topic-root reply. */
  replyToMessageId: number | null
  /** Text of the replied-to message, when the platform includes it. */
  replyToText: string | null
  attachments: InboundAttachment[]
  date: number
  chatType: 'private' | 'group' | 'supergroup' | 'channel'
}

export interface InboundAction extends InboundBase {
  kind: 'action'
  /** Platform callback id (answer it to stop the client spinner). */
  actionId: string
  messageId: number | null
  /**
   * The message the button's message replies to: the user's message or command that brought up a
   * prompt, or the card a prompt is about. Null when it replies to none.
   */
  replyToMessageId: number | null
  data: string
}

export interface InboundThreadRenamed extends InboundBase {
  kind: 'thread_renamed'
  messageId: number
  title: string
}

export interface InboundMembership extends InboundBase {
  kind: 'membership'
  status: string
}

export type InboundEvent = InboundMessage | InboundAction | InboundThreadRenamed | InboundMembership

export interface DownloadedFile {
  path: string
  size: number
  name: string
  mime: string | null
}

export interface MessengerProbe {
  connected: boolean
  botUsername: string | null
  botId: string | null
  spaceTitle: string | null
  isForum: boolean
  canManageThreads: boolean
  canPin: boolean
  canDeleteMessages: boolean
  error: string | null
}

export interface Messenger {
  readonly kind: string
  probe(): Promise<MessengerProbe>
  /**
   * Sends text, splitting long content; returns every message id in order. When a later part fails
   * after earlier ones went out, throws `PartialSendError` with their ids.
   */
  sendText(threadId: number | null, message: OutgoingText): Promise<number[]>
  sendFile(threadId: number | null, file: OutgoingFile): Promise<number>
  editText(messageId: number, message: OutgoingText): Promise<void>
  setButtons(messageId: number, buttons: ButtonRows | null): Promise<void>
  deleteMessage(messageId: number): Promise<void>
  react(messageId: number, emoji: string | null): Promise<void>
  pin(messageId: number): Promise<void>
  createThread(title: string, seed: number): Promise<number>
  renameThread(threadId: number, title: string): Promise<void>
  answerAction(actionId: string, text?: string, alert?: boolean): Promise<void>
  /** Saves an attachment under `destDir`; `signal` cancels it (the partial file is removed). */
  download(attachment: InboundAttachment, destDir: string, signal?: AbortSignal): Promise<DownloadedFile>
  messageLink(messageId: number, threadId: number | null): string | null
  threadLink(threadId: number | null): string | null
  /** Maximum characters of rendered text per message (Telegram: 4096). */
  readonly textLimit: number
}
