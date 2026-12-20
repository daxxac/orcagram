import type { InboundAttachment, InboundEvent, Sender } from '@orcagram/core'
import type { Message, Update, User } from 'grammy/types'

function sender(user: User | undefined): Sender {
  if (!user) return { id: '0', isBot: true }
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ')
  return { id: String(user.id), isBot: user.is_bot, username: user.username, name: name || undefined }
}

function attachmentsOf(msg: Message): InboundAttachment[] {
  const out: InboundAttachment[] = []
  const largestPhoto = msg.photo?.at(-1)
  if (largestPhoto) {
    out.push({
      fileId: largestPhoto.file_id,
      kind: 'photo',
      name: null,
      mime: 'image/jpeg',
      size: largestPhoto.file_size ?? null,
    })
  }
  // Animations arrive with a `document` too; the document entry covers them.
  if (msg.document) {
    out.push({
      fileId: msg.document.file_id,
      kind: 'document',
      name: msg.document.file_name ?? null,
      mime: msg.document.mime_type ?? null,
      size: msg.document.file_size ?? null,
    })
  }
  if (msg.video) {
    out.push({
      fileId: msg.video.file_id,
      kind: 'video',
      name: msg.video.file_name ?? null,
      mime: msg.video.mime_type ?? null,
      size: msg.video.file_size ?? null,
      durationSec: msg.video.duration,
    })
  }
  if (msg.video_note) {
    out.push({
      fileId: msg.video_note.file_id,
      kind: 'video',
      name: null,
      mime: 'video/mp4',
      size: msg.video_note.file_size ?? null,
      durationSec: msg.video_note.duration,
    })
  }
  if (msg.voice) {
    out.push({
      fileId: msg.voice.file_id,
      kind: 'voice',
      name: null,
      mime: msg.voice.mime_type ?? 'audio/ogg',
      size: msg.voice.file_size ?? null,
      durationSec: msg.voice.duration,
    })
  }
  if (msg.audio) {
    out.push({
      fileId: msg.audio.file_id,
      kind: 'audio',
      name: msg.audio.file_name ?? null,
      mime: msg.audio.mime_type ?? null,
      size: msg.audio.file_size ?? null,
      durationSec: msg.audio.duration,
    })
  }
  return out
}

function mapMessage(updateId: number, msg: Message): InboundEvent | null {
  const chatId = String(msg.chat.id)
  const from = sender(msg.from)
  const threadId = msg.is_topic_message ? (msg.message_thread_id ?? null) : null

  if (msg.forum_topic_edited) {
    // Icon-only edits carry no name.
    if (!msg.forum_topic_edited.name) return null
    return {
      kind: 'thread_renamed',
      updateId,
      chatId,
      threadId: msg.message_thread_id ?? null,
      from,
      messageId: msg.message_id,
      title: msg.forum_topic_edited.name,
    }
  }

  const text = msg.text ?? msg.caption ?? ''
  const attachments = attachmentsOf(msg)
  if (!text && attachments.length === 0) return null

  const reply = msg.reply_to_message
  const replyToMessageId = repliesTo(msg)

  return {
    kind: 'message',
    updateId,
    chatId,
    threadId,
    from,
    messageId: msg.message_id,
    text,
    replyToMessageId,
    replyToText: replyToMessageId !== null ? (reply?.text ?? reply?.caption ?? null) : null,
    attachments,
    date: msg.date,
    chatType: msg.chat.type,
  }
}

/** The message `msg` replies to. Inside a topic every message "replies" to the topic's root: not a reply. */
function repliesTo(msg: Message): number | null {
  const reply = msg.reply_to_message
  if (!reply) return null
  const isTopicRoot = reply.forum_topic_created !== undefined || reply.message_id === msg.message_thread_id
  return isTopicRoot ? null : reply.message_id
}

/** Telegram update → Orcagram inbound event; `null` for updates Orcagram does not use. */
export function mapUpdate(update: Update): InboundEvent | null {
  if (update.message) return mapMessage(update.update_id, update.message)
  if (update.callback_query) {
    const cq = update.callback_query
    const message = cq.message
    const accessible = message && message.date !== 0 ? (message as Message) : null
    return {
      kind: 'action',
      updateId: update.update_id,
      chatId: String(message?.chat.id ?? cq.from.id),
      threadId: accessible?.is_topic_message ? (accessible.message_thread_id ?? null) : null,
      from: sender(cq.from),
      actionId: cq.id,
      messageId: message?.message_id ?? null,
      replyToMessageId: accessible ? repliesTo(accessible) : null,
      data: cq.data ?? '',
    }
  }
  if (update.my_chat_member) {
    const m = update.my_chat_member
    return {
      kind: 'membership',
      updateId: update.update_id,
      chatId: String(m.chat.id),
      threadId: null,
      from: sender(m.from),
      status: m.new_chat_member.status,
    }
  }
  return null
}

export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member'] as const
