import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger, MemorySink, type OrcagramPaths, resolvePaths } from '@orcagram/shared'
import { FakeBotApi } from '../../telegram-adapter/test/fake-bot-api.js'
import { saveConfig } from '../src/config-file.js'
import { Daemon } from '../src/daemon.js'
import { FileSecretStore } from '../src/secrets.js'

/** End-to-end rig: a real daemon against a fake Telegram Bot API server and a fake `orca` CLI. */

export const FAKE_ORCA = fileURLToPath(new URL('../../orca-adapter/test/fake-orca.mjs', import.meta.url))
export const CHAT_ID = -1001234567890
export const OWNER = 100
export const BOT_ID = 42

interface Update {
  update_id: number
  message?: Record<string, unknown>
}

export function shopWorld() {
  return {
    projects: [{ id: 'github:acme/shop', displayName: 'shop', sourceRepoIds: ['r-shop'] }],
    worktrees: [
      {
        id: 'r-shop::/work/shop',
        repoId: 'r-shop',
        projectId: 'github:acme/shop',
        path: '/work/shop',
        branch: 'refs/heads/main',
        displayName: 'main',
      },
    ],
    agents: [
      {
        orcaSessionId: 's-claude',
        kind: 'terminal',
        agent: 'claude',
        state: 'done',
        worktreeId: 'r-shop::/work/shop',
        workspace: 'main',
        paneKey: 'tA:lA',
        title: 'Deploy',
      },
    ],
    terminals: [
      {
        handle: 'term_a',
        tabId: 'tA',
        leafId: 'lA',
        incarnationId: 'inc-a',
        connected: true,
        writable: true,
        worktreeId: 'r-shop::/work/shop',
        worktreePath: '/work/shop',
        branch: 'refs/heads/main',
        agentIdentity: 'claude',
      },
    ],
  }
}

export async function until<T>(
  fn: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 50))
  }
}

export class DaemonHarness {
  readonly home: string
  readonly paths: OrcagramPaths
  readonly telegram = new FakeBotApi()
  readonly logs = new MemorySink()
  readonly worldFile: string
  readonly daemons: Daemon[] = []
  private readonly updates: Update[] = []
  private nextUpdateId = 1

  constructor(prefix = 'orcagram-e2e-') {
    this.home = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    this.paths = resolvePaths({ env: { ORCAGRAM_HOME: this.home } })
    this.worldFile = path.join(this.home, 'orca-world.json')
  }

  get secretsFile(): string {
    return path.join(this.home, 'secrets.json')
  }

  /** Starts the fake Bot API and writes a working configuration and token. */
  async setup(): Promise<void> {
    fs.writeFileSync(this.worldFile, JSON.stringify(shopWorld()))
    fs.chmodSync(FAKE_ORCA, 0o755)
    this.telegram
      .on('getMe', () => ({
        ok: true,
        result: {
          id: BOT_ID,
          is_bot: true,
          first_name: 'Orcagram',
          username: 'orcagram_test_bot',
          can_read_all_group_messages: false,
        },
      }))
      .on('getChat', () => ({
        ok: true,
        result: { id: CHAT_ID, type: 'supergroup', title: 'Lab', is_forum: true },
      }))
      .on('getChatMember', () => ({
        ok: true,
        result: {
          status: 'administrator',
          user: { id: BOT_ID, is_bot: true, first_name: 'Orcagram' },
          can_be_edited: false,
          is_anonymous: false,
          can_manage_chat: true,
          can_delete_messages: true,
          can_manage_video_chats: false,
          can_restrict_members: true,
          can_promote_members: false,
          can_change_info: true,
          can_invite_users: true,
          can_post_stories: false,
          can_edit_stories: false,
          can_delete_stories: false,
          can_pin_messages: true,
          can_manage_topics: true,
        },
      }))
      .on('getWebhookInfo', () => ({
        ok: true,
        result: { url: '', has_custom_certificate: false, pending_update_count: 0 },
      }))
      .on('getUpdates', async (body) => {
        const offset = Number(body.offset ?? 0)
        // Like Telegram: a negative offset returns the newest -offset updates and confirms the rest.
        if (offset < 0) {
          const last = this.updates.slice(offset)
          this.updates.splice(0, this.updates.length - last.length)
          return { ok: true, result: last }
        }
        for (let i = 0; i < 6; i++) {
          const ready = this.updates.filter((u) => u.update_id >= offset)
          if (ready.length > 0) return { ok: true, result: ready }
          await new Promise((r) => setTimeout(r, 50))
        }
        return { ok: true, result: [] }
      })
    await this.telegram.start()
    this.writeConfig()
    new FileSecretStore(this.secretsFile).set('telegram-bot-token', this.telegram.token)
  }

  writeConfig(overrides: Record<string, unknown> = {}): void {
    saveConfig(this.paths.configFile, {
      locale: 'en',
      telegram: { chatId: String(CHAT_ID), ownerIds: [String(OWNER)], apiBaseUrl: this.telegram.url },
      host: { orcaBin: FAKE_ORCA, pollIntervalMs: 1000 },
      api: { tcp: true, port: 0 },
      dashboard: { enabled: false },
      routing: { observeSubmitSec: 0 },
      ...overrides,
    })
  }

  async teardown(): Promise<void> {
    for (const d of this.daemons.splice(0)) await d.stop()
    await this.telegram.stop()
    fs.rmSync(this.home, { recursive: true, force: true })
  }

  async startDaemon(): Promise<Daemon> {
    const daemon = this.createDaemon()
    await daemon.start()
    return daemon
  }

  /** A daemon over this rig, not started yet; `teardown` stops it. */
  createDaemon(): Daemon {
    const daemon = new Daemon({
      paths: this.paths,
      secrets: new FileSecretStore(this.secretsFile),
      hostEnv: { PATH: process.env.PATH, FAKE_ORCA_STATE: this.worldFile },
      logger: createLogger({ level: 'debug', sinks: [this.logs] }),
    })
    this.daemons.push(daemon)
    return daemon
  }

  /** A group message from the owner (or another user) as Telegram would deliver it. */
  pushMessage(fields: Record<string, unknown>, from = OWNER): void {
    this.updates.push({
      update_id: this.nextUpdateId++,
      message: {
        message_id: 9000 + this.nextUpdateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: 'supergroup', title: 'Lab', is_forum: true },
        from: { id: from, is_bot: false, first_name: from === OWNER ? 'Owner' : 'Stranger' },
        ...fields,
      },
    })
  }

  /** The owner replies in a topic to one of the bot's messages. */
  pushReply(threadId: number, messageId: number, text: string, from = OWNER): void {
    this.pushMessage(
      {
        message_thread_id: threadId,
        is_topic_message: true,
        text,
        reply_to_message: { message_id: messageId, date: 1, chat: { id: CHAT_ID, type: 'supergroup' } },
      },
      from,
    )
  }

  /** Texts typed into terminals, read from the fake orca's call log. */
  typed(): string[] {
    const log = `${this.worldFile}.log`
    if (!fs.existsSync(log)) return []
    return fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[])
      .filter((a) => a[0] === 'terminal' && a[1] === 'send')
      .flatMap((a) => a.filter((x) => x.startsWith('--text=')).map((x) => x.slice('--text='.length)))
  }
}
