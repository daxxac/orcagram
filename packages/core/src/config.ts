import { NotificationTypeSchema, ProjectModeSchema } from '@orcagram/shared'
import * as z from 'zod'

/**
 * `config.json` — user-editable settings. Secrets are never stored here: `telegram.tokenSecret`
 * names an entry of the OS secret store (macOS Keychain).
 */

const TelegramSchema = z.object({
  /** Forum supergroup id, e.g. `-1001234567890`. */
  chatId: z.string().regex(/^-?\d+$/, 'chatId must be a numeric Telegram chat id'),
  /** Numeric Telegram user ids allowed to control agents. */
  ownerIds: z.array(z.string().regex(/^\d+$/)).min(1),
  /** Name of the secret-store entry that holds the bot token. */
  tokenSecret: z.string().default('telegram-bot-token'),
  /** Alternative Bot API server (tests, self-hosted Bot API). */
  apiBaseUrl: z.string().url().optional(),
})

const HostSchema = z.object({
  kind: z.enum(['orca']).default('orca'),
  /** Path to the `orca` CLI; resolved from PATH and the app bundle when absent. */
  orcaBin: z.string().optional(),
  pollIntervalMs: z.number().int().min(1000).max(60_000).default(4000),
  projectSyncIntervalMs: z.number().int().min(10_000).max(3_600_000).default(60_000),
})

const ProjectRuleSchema = z.object({
  /** Glob over the project id or name: `github:acme/*`, `*-sandbox`. */
  match: z.string().min(1),
  mode: ProjectModeSchema.optional(),
  emoji: z.string().max(16).optional(),
})

const TopicsSchema = z.object({
  /** `eager`: a topic per project at sync. `on-demand`: when the project first notifies. */
  create: z.enum(['eager', 'on-demand']).default('eager'),
  defaultMode: ProjectModeSchema.default('topic'),
  rules: z.array(ProjectRuleSchema).default([]),
  /** Prefix topic titles with an emoji. */
  emojis: z.boolean().default(true),
})

const ProjectOverrideSchema = z.object({
  mode: ProjectModeSchema.optional(),
  emoji: z.string().max(16).optional(),
})

const NotificationsSchema = z.object({
  /** Types delivered without sound unless the priority is high. */
  silentTypes: z.array(NotificationTypeSchema).default(['progress', 'info']),
  /** Identical notifications from one source inside this window are sent once. */
  dedupeWindowSec: z.number().int().min(0).max(86_400).default(600),
})

const RelaySchema = z.object({
  /** The agent's answer to a message sent from Telegram is posted as a reply to it. */
  replies: z.boolean().default(true),
  /**
   * Opt-in: every other finished turn is posted too, silently — the prompt typed in the terminal
   * and the agent's answer. Off by default: it copies whole terminal conversations into Telegram,
   * where secrets are only masked by pattern (`redactSecrets`). `/mirror on` turns it on for one
   * project or for all.
   */
  mirror: z.boolean().default(false),
})

const RoutingSchema = z.object({
  /** A message without a reply goes straight to the only live agent of the project. */
  autoDeliverSingleAgent: z.boolean().default(true),
  /** Prefix replies with a short "Re: …" line naming the message they answer. */
  replyContext: z.boolean().default(true),
  /** Seconds to watch for the agent starting its turn after a delivery. */
  observeSubmitSec: z.number().int().min(0).max(30).default(6),
})

const DashboardSchema = z.object({
  enabled: z.boolean().default(true),
  pin: z.boolean().default(true),
  /** Minimum seconds between two edits of the dashboard message. */
  minEditIntervalSec: z.number().int().min(3).max(600).default(10),
})

const VoiceSchema = z.object({
  /** `openai-whisper`: the local `whisper` CLI. `openai-api`: OpenAI's transcription API, your key. */
  engine: z.enum(['none', 'openai-whisper', 'openai-api']).default('none'),
  /** Executable of the local engine (`whisper`); resolved from PATH when absent. */
  command: z.string().optional(),
  /** Local Whisper model (`small`, `medium`, `turbo`, …). */
  model: z.string().default('small'),
  /** Force a language (`ru`, `en`, `he`); auto-detected when absent. */
  language: z.string().max(8).optional(),
  /** Send the transcript without asking for confirmation. */
  autoSend: z.boolean().default(false),
  /** Secret-store entry with the API key for `openai-api`. */
  apiKeySecret: z.string().default('openai-api-key'),
  apiModel: z.string().default('whisper-1'),
  /** OpenAI-compatible endpoint for `openai-api`. */
  apiBaseUrl: z.string().url().default('https://api.openai.com/v1'),
})

/** The Telegram Bot API lets bots download files of at most 20 MB (`getFile`). */
export const TELEGRAM_DOWNLOAD_LIMIT = 20 * 1024 * 1024

const AttachmentsSchema = z.object({
  /**
   * Largest file received from Telegram; larger ones are refused up front, from the size Telegram
   * reports. Capped at 20 MB: the Bot API cannot download bigger files for a bot.
   */
  maxBytes: z.number().int().min(1024).max(TELEGRAM_DOWNLOAD_LIMIT).default(TELEGRAM_DOWNLOAD_LIMIT),
  retentionDays: z.number().int().min(1).max(90).default(7),
})

const HistorySchema = z.object({
  /**
   * Days Orcagram keeps finished history: delivered or abandoned messages, closed notifications and
   * what replies to them route by, ended sessions. At least 7: buttons live at most that long
   * (`security.actionTtlSec`), so nothing a button can still act on is ever pruned.
   */
  retentionDays: z.number().int().min(7).max(3650).default(30),
})

const FilesSchema = z.object({
  /**
   * Folders agents may send files from besides their own project and temp folders, e.g.
   * `~/Desktop`. Files that look like credentials are never sent, wherever they are.
   */
  allowedRoots: z.array(z.string().min(1)).default([]),
})

const ApiSchema = z.object({
  /** Also listen on 127.0.0.1 (bearer token) for agents that only speak HTTP. */
  tcp: z.boolean().default(true),
  port: z.number().int().min(0).max(65_535).default(47_321),
})

const SecuritySchema = z.object({
  /** Lifetime of inline buttons; expired buttons do nothing. */
  actionTtlSec: z
    .number()
    .int()
    .min(60)
    .max(7 * 86_400)
    .default(86_400),
})

export const ConfigSchema = z.object({
  version: z.literal(1).default(1),
  locale: z.enum(['en', 'ru']).default('en'),
  telegram: TelegramSchema,
  host: HostSchema.prefault({}),
  topics: TopicsSchema.prefault({}),
  projects: z.record(z.string(), ProjectOverrideSchema).default({}),
  notifications: NotificationsSchema.prefault({}),
  routing: RoutingSchema.prefault({}),
  relay: RelaySchema.prefault({}),
  dashboard: DashboardSchema.prefault({}),
  voice: VoiceSchema.prefault({}),
  attachments: AttachmentsSchema.prefault({}),
  history: HistorySchema.prefault({}),
  files: FilesSchema.prefault({}),
  api: ApiSchema.prefault({}),
  security: SecuritySchema.prefault({}),
})

export type OrcagramConfig = z.output<typeof ConfigSchema>
export type OrcagramConfigInput = z.input<typeof ConfigSchema>
export type Locale = OrcagramConfig['locale']

export function parseConfig(input: unknown): OrcagramConfig {
  return ConfigSchema.parse(input)
}

/** Glob match supporting `*` and `?`, case-insensitive. */
export function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i').test(value)
}
