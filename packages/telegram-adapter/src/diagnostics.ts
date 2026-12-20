import fs from 'node:fs'
import path from 'node:path'
import { COMMAND_MENU, type Locale } from '@orcagram/core'
import type { Api } from 'grammy'
import { toOrcagramError } from './errors.js'
import { grammySignal } from './messenger.js'

export interface BotInspection {
  bot: { id: string; username: string; canReadAllGroupMessages: boolean }
  /** Host of the configured webhook (the path may carry secrets and is never shown). */
  webhook: { active: boolean; host: string | null; pendingUpdates: number; lastError: string | null }
  chat: {
    id: string
    title: string | null
    type: string
    isForum: boolean
  } | null
  rights: {
    status: string
    isAdmin: boolean
    canManageTopics: boolean
    canPinMessages: boolean
    canDeleteMessages: boolean
  } | null
  chatError: string | null
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

/** Everything `doctor` and `init` need to know about the bot, without changing anything. */
export async function inspectBot(api: Api, chatId: string | null): Promise<BotInspection> {
  let me: Awaited<ReturnType<Api['getMe']>>
  let hook: Awaited<ReturnType<Api['getWebhookInfo']>>
  try {
    me = await api.getMe()
    hook = await api.getWebhookInfo()
  } catch (err) {
    throw toOrcagramError(err, 'getMe')
  }
  const result: BotInspection = {
    bot: {
      id: String(me.id),
      username: me.username ?? '',
      canReadAllGroupMessages: me.can_read_all_group_messages,
    },
    webhook: {
      active: hook.url !== '',
      host: hook.url ? hostOf(hook.url) : null,
      pendingUpdates: hook.pending_update_count,
      lastError: hook.last_error_message ?? null,
    },
    chat: null,
    rights: null,
    chatError: null,
  }
  if (!chatId) return result
  try {
    const chat = await api.getChat(chatId)
    result.chat = {
      id: String(chat.id),
      title: 'title' in chat ? (chat.title ?? null) : null,
      type: chat.type,
      isForum: chat.type === 'supergroup' && chat.is_forum === true,
    }
    const member = await api.getChatMember(chatId, me.id)
    const creator = member.status === 'creator'
    const admin = member.status === 'administrator' ? member : null
    result.rights = {
      status: member.status,
      isAdmin: creator || admin !== null,
      canManageTopics: creator || admin?.can_manage_topics === true,
      canPinMessages: creator || admin?.can_pin_messages === true,
      canDeleteMessages: creator || admin?.can_delete_messages === true,
    }
  } catch (err) {
    result.chatError = toOrcagramError(err, 'getChat').message
  }
  return result
}

export interface WebhookBackup {
  savedAt: string
  url: string
  hasCustomCertificate: boolean
  maxConnections: number | null
  allowedUpdates: string[] | null
  ipAddress: string | null
  note: string
}

/**
 * Switches a bot from a webhook to long polling. The webhook settings are saved first (0600) so
 * they can be restored; pending updates are kept. Call only after the owner confirmed.
 */
export async function takeOverWebhook(
  api: Api,
  backupDir: string,
): Promise<{ backupFile: string; host: string | null }> {
  const hook = await api.getWebhookInfo().catch((err) => {
    throw toOrcagramError(err, 'getWebhookInfo')
  })
  if (!hook.url) return { backupFile: '', host: null }
  const backup: WebhookBackup = {
    savedAt: new Date().toISOString(),
    url: hook.url,
    hasCustomCertificate: hook.has_custom_certificate,
    maxConnections: hook.max_connections ?? null,
    allowedUpdates: hook.allowed_updates ?? null,
    ipAddress: hook.ip_address ?? null,
    note: 'Telegram does not return the webhook secret_token; the service that owned this webhook must register it again to restore it.',
  }
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const backupFile = path.join(backupDir, `webhook-${backup.savedAt.replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(backupFile, `${JSON.stringify(backup, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  try {
    await api.deleteWebhook({ drop_pending_updates: false })
  } catch (err) {
    throw toOrcagramError(err, 'deleteWebhook')
  }
  return { backupFile, host: hostOf(hook.url) }
}

/** Registers the command menu for the Orcagram group only, leaving the bot's other chats untouched. */
export async function registerCommands(
  api: Api,
  chatId: string,
  locale: Locale,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await api.setMyCommands(
      COMMAND_MENU[locale],
      { scope: { type: 'chat', chat_id: chatId } },
      signal && grammySignal(signal),
    )
  } catch (err) {
    throw toOrcagramError(err, 'setMyCommands')
  }
}
