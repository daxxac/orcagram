import type { Message, Update } from 'grammy/types'
import { describe, expect, it } from 'vitest'
import { safeFileName } from '../src/messenger.js'
import { mapUpdate } from '../src/updates.js'

const chat = { id: -1001234567890, type: 'supergroup' as const, title: 'Group', is_forum: true as const }
const owner = { id: 123, is_bot: false, first_name: 'Owner' }

/** A group message as updates carry it, and the shape of the message it replies to. */
type GroupMessage = NonNullable<Update['message']>
type RepliedMessage = NonNullable<Message['reply_to_message']>

function message(partial: Partial<GroupMessage>): Update {
  return { update_id: 1, message: { message_id: 50, date: 1, chat, from: owner, ...partial } as GroupMessage }
}

describe('mapping Telegram updates', () => {
  it('treats the implicit topic-root reply as no reply', () => {
    const event = mapUpdate(
      message({
        text: 'hello',
        is_topic_message: true,
        message_thread_id: 7,
        reply_to_message: {
          message_id: 7,
          date: 1,
          chat,
          forum_topic_created: { name: 't', icon_color: 1 },
        } as RepliedMessage,
      }),
    )
    expect(event).toMatchObject({ kind: 'message', threadId: 7, replyToMessageId: null })
  })

  it('keeps real replies inside a topic', () => {
    const event = mapUpdate(
      message({
        text: 'yes',
        is_topic_message: true,
        message_thread_id: 7,
        reply_to_message: { message_id: 42, date: 1, chat, text: 'question?' } as RepliedMessage,
      }),
    )
    expect(event).toMatchObject({ threadId: 7, replyToMessageId: 42, replyToText: 'question?' })
  })

  it('maps General messages to thread null', () => {
    expect(mapUpdate(message({ text: '/status' }))).toMatchObject({ threadId: null, text: '/status' })
  })

  it('maps topic renames', () => {
    const event = mapUpdate(
      message({ message_thread_id: 7, is_topic_message: true, forum_topic_edited: { name: 'Mine' } }),
    )
    expect(event).toMatchObject({ kind: 'thread_renamed', threadId: 7, title: 'Mine' })
  })

  it('ignores icon-only topic edits and service messages', () => {
    expect(mapUpdate(message({ forum_topic_edited: { icon_custom_emoji_id: 'x' } }))).toBeNull()
    expect(mapUpdate(message({ pinned_message: { message_id: 1, date: 0, chat } as never }))).toBeNull()
  })

  it('maps voice notes and photos with captions', () => {
    const voice = mapUpdate(
      message({ voice: { file_id: 'v', file_unique_id: 'u', duration: 3, mime_type: 'audio/ogg' } }),
    )
    expect(voice).toMatchObject({ attachments: [{ kind: 'voice', fileId: 'v', durationSec: 3 }] })
    const photo = mapUpdate(
      message({
        caption: 'look',
        photo: [
          { file_id: 'small', file_unique_id: 's', width: 90, height: 90 },
          { file_id: 'big', file_unique_id: 'b', width: 1280, height: 1280, file_size: 1000 },
        ],
      }),
    )
    expect(photo).toMatchObject({ text: 'look', attachments: [{ kind: 'photo', fileId: 'big', size: 1000 }] })
  })

  it('maps button presses with their topic', () => {
    const event = mapUpdate({
      update_id: 9,
      callback_query: {
        id: 'cb1',
        from: owner,
        chat_instance: 'x',
        data: 'a:abc',
        message: { message_id: 77, date: 5, chat, is_topic_message: true, message_thread_id: 7 } as Message,
      },
    })
    expect(event).toEqual({
      kind: 'action',
      updateId: 9,
      chatId: '-1001234567890',
      threadId: 7,
      from: { id: '123', isBot: false, username: undefined, name: 'Owner' },
      actionId: 'cb1',
      messageId: 77,
      replyToMessageId: null,
      data: 'a:abc',
    })
  })

  it('gives a button press the message its prompt replies to, but not the topic root', () => {
    const press = (reply: Partial<Message>) =>
      mapUpdate({
        update_id: 10,
        callback_query: {
          id: 'cb2',
          from: owner,
          chat_instance: 'x',
          data: 'a:def',
          message: {
            message_id: 78,
            date: 5,
            chat,
            is_topic_message: true,
            message_thread_id: 7,
            reply_to_message: { date: 4, chat, ...reply } as Message,
          } as Message,
        },
      })
    expect(press({ message_id: 70 })).toMatchObject({ messageId: 78, replyToMessageId: 70 })
    expect(press({ message_id: 7 })).toMatchObject({ replyToMessageId: null })
  })
})

describe('safe file names', () => {
  it('drops directories and dangerous characters', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd')
    expect(safeFileName('..\\..\\evil.sh')).toBe('evil.sh')
    expect(safeFileName('my report (final).pdf')).toBe('my report (final).pdf')
    expect(safeFileName('a\u0000b$c`rm -rf`.txt')).toBe('ab_c_rm -rf_.txt')
    expect(safeFileName('.hidden')).toBe('hidden')
    expect(safeFileName('отчёт.docx')).toBe('отчёт.docx')
  })
})
