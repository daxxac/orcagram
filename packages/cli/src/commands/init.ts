import { defaultSecretStore, readConfigInput, saveConfig } from '@orcagram/daemon'
import { OrcaAgentHost, OrcaCli, resolveOrcaBin } from '@orcagram/orca-adapter'
import { errorMessage, silentLogger, which } from '@orcagram/shared'
import { createApi, inspectBot, takeOverWebhook } from '@orcagram/telegram-adapter'
import { type Context, daemonHealth } from '../context.js'
import { installRuntime, installShim, MIN_NODE_TEXT, nodeSupported } from '../runtime.js'
import { askSecret, c, confirm, interactive, out, readStdin, step } from '../ui.js'
import { bringUpService } from './service.js'

export interface InitOptions {
  tokenStdin: boolean
  chatId?: string
  ownerIds: string[]
  locale?: 'en' | 'ru'
  takeOverWebhook: boolean
  exclude: string[]
  voice?: boolean
  service: boolean
  yes: boolean
}

const TOKEN = /^\d{5,}:[A-Za-z0-9_-]{30,}$/

type Api = ReturnType<typeof createApi>

/** Waits for a message in a forum group the bot is in; returns the group and the sender. */
async function detectGroup(
  api: Api,
): Promise<{ chatId: string; title: string; ownerId: string; ownerName: string }> {
  out(`  Send any message in your Telegram group (with Topics on) where the bot is an admin…`)
  const deadline = Date.now() + 5 * 60_000
  let offset: number | undefined
  while (Date.now() < deadline) {
    const updates = await api.getUpdates({ offset, timeout: 30, allowed_updates: ['message'] })
    for (const u of updates) {
      offset = u.update_id + 1
      const m = u.message
      if (m && m.chat.type === 'supergroup' && m.from && !m.from.is_bot) {
        // Confirm the updates we read so the service does not handle the setup message.
        await api.getUpdates({ offset, timeout: 0 })
        return {
          chatId: String(m.chat.id),
          title: m.chat.title,
          ownerId: String(m.from.id),
          ownerName: m.from.username ? `@${m.from.username}` : m.from.first_name,
        }
      }
    }
  }
  throw new Error('No group message arrived in 5 minutes; pass --chat-id and --owner-id instead')
}

export async function runInit(ctx: Context, opts: InitOptions): Promise<void> {
  const { paths } = ctx
  out(c.bold('Orcagram setup'))
  if (!nodeSupported())
    throw new Error(`Node.js ${MIN_NODE_TEXT} or newer is required (found ${process.versions.node})`)
  step('ok', 'Node.js', process.versions.node)
  // Refuse before anything is written: the service manager below exists for macOS only.
  if (opts.service && process.platform !== 'darwin')
    throw new Error(
      'The background service is available on macOS only. Elsewhere run `orcagram init --no-service`, then keep `orcagram daemon` running with your own service manager.',
    )

  // Orca
  const existing = readConfigInput(paths.configFile) ?? {}
  const existingHost = (existing.host ?? {}) as { orcaBin?: string }
  const orcaBin = resolveOrcaBin(existingHost.orcaBin)
  if (!orcaBin)
    step('warn', 'Orca CLI', 'not found — install Orca (orca.stably.ai); Orcagram will connect once it runs')
  else {
    const host = new OrcaAgentHost({ cli: new OrcaCli({ bin: orcaBin }), logger: silentLogger })
    const probe = await host.probe()
    step(
      probe.reachable ? 'ok' : 'warn',
      'Orca',
      probe.reachable ? `${probe.version} (${orcaBin})` : `${probe.error ?? 'not running'} — start Orca`,
    )
  }

  // Token
  const secrets = defaultSecretStore(paths.home)
  const existingTelegram = (existing.telegram ?? {}) as {
    chatId?: string
    ownerIds?: string[]
    tokenSecret?: string
    apiBaseUrl?: string
  }
  const tokenSecret = existingTelegram.tokenSecret ?? 'telegram-bot-token'
  let token: string | null = null
  if (opts.tokenStdin) token = (await readStdin()).trim()
  else token = secrets.get(tokenSecret)
  if (!token) {
    if (!interactive())
      throw new Error('No bot token: pipe it with --token-stdin (it is never printed or logged)')
    out('  Create a bot with @BotFather (or reuse one) and paste its token.')
    token = await askSecret('  Bot token: ')
  }
  if (!TOKEN.test(token)) throw new Error('That does not look like a bot token (expected 123456:ABC…)')
  const api = createApi(token, existingTelegram.apiBaseUrl)
  const me = await api.getMe().catch((err: unknown) => {
    throw new Error(`Telegram rejected the token: ${errorMessage(err)}`)
  })
  step('ok', 'Bot', `@${me.username}`)

  // Webhook: Orcagram receives updates by long polling, which Telegram refuses while a webhook is set.
  const webhook = await api.getWebhookInfo()
  if (webhook.url) {
    const host = URL.canParse(webhook.url) ? new URL(webhook.url).host : 'another server'
    out(`  ${c.yellow('!')} This bot delivers its updates to a webhook at ${c.bold(host)}.`)
    out('    Orcagram needs them by polling; the webhook settings are saved to a backup first.')
    const consent = opts.takeOverWebhook || (!opts.yes && (await confirm('    Remove the webhook now?')))
    if (!consent)
      throw new Error('Kept the webhook; rerun with --take-over-webhook when the other consumer is retired')
    const { backupFile } = await takeOverWebhook(api, paths.backupDir)
    step('ok', 'Webhook removed', `backup: ${backupFile}`)
  } else step('ok', 'Updates', 'long polling (no webhook)')

  // The daemon must not poll while init reads updates to find the group.
  let chatId = opts.chatId ?? existingTelegram.chatId
  let ownerIds = opts.ownerIds.length ? opts.ownerIds : (existingTelegram.ownerIds ?? [])
  if (!chatId) {
    if (!interactive()) throw new Error('Pass --chat-id (and --owner-id) when not running in a terminal')
    if (await daemonHealth(ctx.client))
      throw new Error('Stop the running daemon first (orcagram stop) so setup can read updates')
    const found = await detectGroup(api)
    chatId = found.chatId
    out(
      `  Found ${c.bold(found.title)} (${found.chatId}); message from ${found.ownerName} (${found.ownerId}).`,
    )
    if (ownerIds.length === 0) {
      if (!(await confirm(`  Is ${found.ownerName} you (the only person allowed to control agents)?`, true)))
        throw new Error('Pass your numeric Telegram user id with --owner-id')
      ownerIds = [found.ownerId]
    }
  }
  if (ownerIds.length === 0) throw new Error('Pass your numeric Telegram user id with --owner-id')

  const bot = await inspectBot(api, chatId)
  if (!bot.chat)
    throw new Error(`The bot cannot open the group ${chatId}: ${bot.chatError ?? 'unknown error'}`)
  if (!bot.chat.isForum) throw new Error(`${bot.chat.title ?? chatId}: turn Topics on in the group settings`)
  if (!bot.rights?.isAdmin || !bot.rights.canManageTopics)
    throw new Error('Make the bot an administrator of the group with the "Manage topics" right')
  step(
    'ok',
    'Group',
    `${bot.chat.title ?? chatId} — admin, topics${bot.rights.canPinMessages ? ', pin' : ''}${bot.rights.canDeleteMessages ? ', delete' : ''}`,
  )
  step('ok', 'Owner', ownerIds.join(', '))

  // Voice
  const voiceInput = (existing.voice ?? {}) as Record<string, unknown>
  let voice = voiceInput
  if (opts.voice !== false && !voiceInput.engine) {
    const whisper = which('whisper')
    if (whisper && which('ffmpeg')) {
      // The absolute path: the background service does not see this shell's PATH.
      voice = {
        ...voiceInput,
        engine: 'openai-whisper',
        command: whisper,
        model: voiceInput.model ?? 'small',
      }
      step('ok', 'Voice', `local Whisper (${whisper})`)
    } else
      step('skip', 'Voice', 'local Whisper not found (pip install openai-whisper) — voice messages are off')
  } else if (opts.voice === false) voice = { ...voiceInput, engine: 'none' }

  // Config + secret
  const topics = (existing.topics ?? {}) as { rules?: Array<{ match: string; mode?: string }> }
  const rules = [...(topics.rules ?? [])]
  for (const match of opts.exclude)
    if (!rules.some((r) => r.match === match)) rules.push({ match, mode: 'off' })
  secrets.set(tokenSecret, token)
  step('ok', 'Token stored', secrets.kind)
  saveConfig(paths.configFile, {
    ...existing,
    locale: opts.locale ?? (existing.locale as string | undefined) ?? 'en',
    telegram: { ...existingTelegram, chatId, ownerIds, tokenSecret },
    topics: { ...topics, rules },
    voice,
    // The absolute path: the background service does not see this shell's PATH.
    ...(orcaBin ? { host: { ...existingHost, orcaBin } } : {}),
  })
  step('ok', 'Config', paths.configFile)
  if (opts.exclude.length) step('ok', 'Excluded projects', opts.exclude.join(', '))

  // Service
  if (!opts.service) {
    out(`\nRun ${c.bold('orcagram daemon')} under your own service manager to start Orcagram.`)
    return
  }
  const runtime = installRuntime(paths)
  await bringUpService(ctx, runtime, { reloadConfig: true, configured: true })
  step('ok', 'Background service', 'launchd agent (starts at login)')
  const shim = installShim(runtime)
  step(
    shim.installed ? 'ok' : 'skip',
    '`orcagram` command for agents',
    shim.installed ? shim.path! : shim.reason,
  )

  const report = await ctx.client.sync()
  step(
    report.errors.length ? 'warn' : 'ok',
    'Topics',
    `${report.projectsSeen} projects, ${report.topicsCreated.length} topics created${report.errors.length ? `, ${report.errors.length} errors` : ''}`,
  )
  out('')
  out(c.bold('Next:'))
  out(`  ${c.cyan('orcagram mcp install')}   connect Claude Code and Codex (shows the changes first)`)
  out(`  ${c.cyan('orcagram plugin install')} resume ended sessions from Telegram (Orca asks you to approve)`)
  out(`  ${c.cyan('orcagram instructions')}  a snippet for AGENTS.md / CLAUDE.md`)
  out(`  ${c.cyan('orcagram doctor')}        check everything again`)
}
