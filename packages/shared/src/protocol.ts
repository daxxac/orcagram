/**
 * Local API v1 — the contract between the daemon and its clients (CLI, MCP server, Orca plugin,
 * scripts). Transport: HTTP/1.1 over a Unix domain socket (permission-protected), or over
 * 127.0.0.1 with a bearer token. Every response is `{ ok: true, result }` or `{ ok: false, error }`.
 */
import * as z from 'zod'

export const NOTIFICATION_TYPES = [
  'success',
  'error',
  'warning',
  'question',
  'approval',
  'progress',
  'info',
] as const
export const NotificationTypeSchema = z.enum(NOTIFICATION_TYPES)
export type NotificationType = z.infer<typeof NotificationTypeSchema>

export const PrioritySchema = z.enum(['low', 'normal', 'high'])
export type Priority = z.infer<typeof PrioritySchema>

export const AGENT_STATES = ['working', 'blocked', 'waiting', 'done'] as const
export const AgentStateSchema = z.enum(AGENT_STATES)
export type AgentState = z.infer<typeof AgentStateSchema>

/** Environment variables a client may forward to identify the calling agent. Nothing else leaves the process. */
export const CALLER_ENV_KEYS = [
  'ORCA_TERMINAL_HANDLE',
  'ORCA_PANE_KEY',
  'ORCA_AGENT_PANE',
  'ORCA_WORKTREE_ID',
  'ORCA_WORKSPACE_ID',
  'ORCA_TAB_ID',
  'ORCA_APP_VERSION',
  'TERM_PROGRAM',
  'CLAUDECODE',
  'CODEX_SANDBOX',
  'GEMINI_CLI',
  'TMUX_PANE',
] as const

export const CallerContextSchema = z.object({
  env: z.record(z.string(), z.string().max(512)).default({}),
  cwd: z.string().max(4096).optional(),
  pid: z.number().int().positive().optional(),
})
export type CallerContext = z.infer<typeof CallerContextSchema>

/** Collects the whitelisted identity variables from an environment (used by CLI and MCP server). */
export function collectCallerContext(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): CallerContext {
  const picked: Record<string, string> = {}
  for (const key of CALLER_ENV_KEYS) {
    const value = env[key]
    if (typeof value === 'string' && value.length > 0 && value.length <= 512) picked[key] = value
  }
  return { env: picked, cwd, pid: process.ppid > 1 ? process.ppid : process.pid }
}

/** `POST /v1/whoami`: how the daemon attributes a caller. */
export const CallerIdentityInfoSchema = z.object({
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  threadId: z.number().nullable(),
  worktreeId: z.string().nullable(),
  branch: z.string().nullable(),
  agentType: z.string().nullable(),
  sessionId: z.string().nullable(),
  state: AgentStateSchema.nullable(),
})
export type CallerIdentityInfo = z.infer<typeof CallerIdentityInfoSchema>

export const ActionSchema = z.object({
  label: z.string().trim().min(1).max(48),
  value: z.string().min(1).max(4000),
})
export type Action = z.infer<typeof ActionSchema>

export const FileRefSchema = z.object({
  path: z.string().min(1).max(4096),
  name: z.string().max(255).optional(),
  kind: z.enum(['auto', 'photo', 'document', 'video']).default('auto'),
})
export type FileRef = z.infer<typeof FileRefSchema>

export const ReplyModeSchema = z.enum(['terminal', 'return'])
export type ReplyMode = z.infer<typeof ReplyModeSchema>

export const NotifyRequestSchema = z
  .object({
    type: NotificationTypeSchema.default('info'),
    title: z.string().trim().max(200).optional(),
    message: z.string().max(200_000).default(''),
    priority: PrioritySchema.default('normal'),
    /** Force a silent (or loud) Telegram notification instead of the per-type default. */
    silent: z.boolean().optional(),
    actions: z.array(ActionSchema).max(12).optional(),
    files: z.array(FileRefSchema).max(10).optional(),
    /** Identical dedupe keys within the dedupe window are sent once. */
    dedupeKey: z.string().max(200).optional(),
    /** Explicit Orca session id; normally resolved from `caller`. */
    sessionId: z.string().max(200).optional(),
    /** Explicit project id or name; normally resolved from `caller`. */
    project: z.string().max(400).optional(),
    caller: CallerContextSchema.optional(),
    /** `terminal`: replies are typed into the agent. `return`: replies are kept for `get_reply`. */
    replyMode: ReplyModeSchema.default('terminal'),
  })
  .refine((v) => v.message.trim().length > 0 || (v.title?.length ?? 0) > 0 || (v.files?.length ?? 0) > 0, {
    message: 'Provide a message, a title or at least one file',
  })
export type NotifyRequest = z.input<typeof NotifyRequestSchema>
export type NotifyRequestParsed = z.output<typeof NotifyRequestSchema>

export const NotifyResultSchema = z.object({
  notificationId: z.string(),
  deduplicated: z.boolean(),
  messageIds: z.array(z.number()),
  project: z.object({ id: z.string(), name: z.string() }).nullable(),
  threadId: z.number().nullable(),
  link: z.string().nullable(),
  /** Whether a reply in Telegram can be routed back to the calling agent. */
  routable: z.boolean(),
  sessionId: z.string().nullable(),
  warnings: z.array(z.string()),
})
export type NotifyResult = z.infer<typeof NotifyResultSchema>

export const AskRequestSchema = z.object({
  question: z.string().trim().min(1).max(20_000),
  title: z.string().trim().max(200).optional(),
  type: z.enum(['question', 'approval']).default('question'),
  /** Quick answers shown as buttons; the label is shown, the value is returned. */
  options: z.array(ActionSchema).max(10).optional(),
  priority: PrioritySchema.default('high'),
  /** Seconds to block for an answer (0 = return immediately with status `pending`). */
  waitSec: z.number().int().min(0).max(3600).default(0),
  /** After this many seconds without an answer the question expires (default 24h). */
  expiresInSec: z
    .number()
    .int()
    .min(60)
    .max(7 * 24 * 3600)
    .default(24 * 3600),
  sessionId: z.string().max(200).optional(),
  project: z.string().max(400).optional(),
  caller: CallerContextSchema.optional(),
})
export type AskRequest = z.input<typeof AskRequestSchema>
export type AskRequestParsed = z.output<typeof AskRequestSchema>

export const AnswerSchema = z.object({
  text: z.string(),
  source: z.enum(['reply', 'button', 'voice', 'message']),
  at: z.string(),
  files: z.array(z.string()).default([]),
})
export type Answer = z.infer<typeof AnswerSchema>

export const QuestionStatusSchema = z.enum(['pending', 'answered', 'expired', 'cancelled'])
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>

export const AskResultSchema = z.object({
  questionId: z.string(),
  status: QuestionStatusSchema,
  answer: AnswerSchema.nullable(),
  messageIds: z.array(z.number()),
  link: z.string().nullable(),
})
export type AskResult = z.infer<typeof AskResultSchema>

export const SessionInfoSchema = z.object({
  sessionId: z.string(),
  agentType: z.string(),
  agentLabel: z.string(),
  kind: z.enum(['terminal', 'chat']),
  state: AgentStateSchema,
  live: z.boolean(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  branch: z.string().nullable(),
  workspace: z.string().nullable(),
  title: z.string().nullable(),
  terminalHandle: z.string().nullable(),
  updatedAt: z.number(),
  pendingQuestions: z.number().int(),
  queuedMessages: z.number().int(),
})
export type SessionInfo = z.infer<typeof SessionInfoSchema>

export const ProjectModeSchema = z.enum(['topic', 'general', 'off'])
export type ProjectMode = z.infer<typeof ProjectModeSchema>

export const ProjectInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  mode: ProjectModeSchema,
  removed: z.boolean(),
  threadId: z.number().nullable(),
  topicTitle: z.string().nullable(),
  topicTitleLocked: z.boolean(),
  link: z.string().nullable(),
  liveSessions: z.number().int(),
})
export type ProjectInfo = z.infer<typeof ProjectInfoSchema>

export const ProjectUpdateSchema = z.object({
  mode: ProjectModeSchema.optional(),
  emoji: z.string().max(16).nullable().optional(),
  /** Bind an existing forum topic (message_thread_id) to the project. */
  threadId: z.number().int().positive().optional(),
  /** Rename the topic (also locks the title against automatic renames). */
  topicTitle: z.string().trim().min(1).max(128).optional(),
})
export type ProjectUpdate = z.infer<typeof ProjectUpdateSchema>

export const SyncReportSchema = z.object({
  projectsSeen: z.number().int(),
  topicsCreated: z.array(z.string()),
  topicsRenamed: z.array(z.string()),
  projectsRemoved: z.array(z.string()),
  skipped: z.array(z.object({ project: z.string(), reason: z.string() })),
  errors: z.array(z.object({ project: z.string(), error: z.string() })),
})
export type SyncReport = z.infer<typeof SyncReportSchema>

export const CheckStatusSchema = z.enum(['ok', 'warn', 'fail', 'skip'])
export const CheckSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: CheckStatusSchema,
  detail: z.string(),
  fix: z.string().optional(),
})
export type Check = z.infer<typeof CheckSchema>

export const HealthSchema = z.object({
  service: z.literal('orcagram'),
  version: z.string(),
  apiVersion: z.number().int(),
  pid: z.number().int(),
  startedAt: z.string(),
  configured: z.boolean(),
  /** Why the engine is not running although the daemon is: invalid config, no token, a failed start. */
  lastError: z.string().nullable().optional(),
})
export type Health = z.infer<typeof HealthSchema>

export const StatusSchema = z.object({
  health: HealthSchema,
  telegram: z.object({
    connected: z.boolean(),
    botUsername: z.string().nullable(),
    chatTitle: z.string().nullable(),
    polling: z.enum(['starting', 'running', 'stopped', 'conflict', 'error']),
    lastError: z.string().nullable(),
  }),
  host: z.object({
    kind: z.string(),
    reachable: z.boolean(),
    version: z.string().nullable(),
    lastError: z.string().nullable(),
    bridge: z.boolean(),
  }),
  counts: z.object({
    projects: z.number().int(),
    topics: z.number().int(),
    liveSessions: z.number().int(),
    working: z.number().int(),
    waiting: z.number().int(),
    idle: z.number().int(),
    pendingQuestions: z.number().int(),
    queuedMessages: z.number().int(),
  }),
  mutedUntil: z.string().nullable(),
})
export type Status = z.infer<typeof StatusSchema>

/** Events pushed by the Orca plugin bridge (worker) to the daemon. */
export const HostEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('agent.status.changed'),
    paneKey: z.string(),
    terminalId: z.string().optional(),
    /** The workspace as Orca's host API names it (`workspace.list` id). */
    workspaceId: z.string().nullable().optional(),
    /** The agent's own conversation id: what `agent.resume` takes. */
    sessionId: z.string().optional(),
    /** The agent that runs that conversation (`claude`, `codex`, …), when Orca lists it. */
    agent: z.string().optional(),
    state: AgentStateSchema,
    receivedAt: z.number(),
  }),
  z.object({ type: z.literal('workspace.created'), workspaceId: z.string(), path: z.string().optional() }),
  z.object({ type: z.literal('workspace.removed'), workspaceId: z.string(), path: z.string().optional() }),
  z.object({ type: z.literal('projects.changed') }),
])
export type HostEvent = z.infer<typeof HostEventSchema>

export const HostEventsRequestSchema = z.object({
  bridgeId: z.string().min(1).max(100),
  capabilities: z.array(z.string()).max(50).default([]),
  events: z.array(HostEventSchema).max(500).default([]),
})
export type HostEventsRequest = z.input<typeof HostEventsRequestSchema>

/**
 * Commands the daemon asks the plugin bridge to run with host APIs the CLI lacks. `agent.resume`
 * takes exactly what Orca's `agent.resume` does: the workspace (host API id), the agent and the
 * agent's own conversation id, all as the plugin reported them for the session.
 */
export const BridgeCommandSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.string(),
    kind: z.literal('agent.resume'),
    workspaceId: z.string(),
    agent: z.string(),
    sessionId: z.string(),
  }),
])
export type BridgeCommand = z.infer<typeof BridgeCommandSchema>

export const BridgeCommandResultSchema = z.object({
  ok: z.boolean(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.string().optional(),
})
export type BridgeCommandResult = z.infer<typeof BridgeCommandResultSchema>

export const WaitingItemSchema = z.object({
  kind: z.enum(['question', 'approval', 'agent_waiting', 'agent_blocked']),
  projectName: z.string().nullable(),
  agentLabel: z.string(),
  branch: z.string().nullable(),
  summary: z.string(),
  link: z.string().nullable(),
  since: z.string(),
})
export type WaitingItem = z.infer<typeof WaitingItemSchema>

export type ApiSuccess<T> = { ok: true; result: T }
export type ApiFailure = {
  ok: false
  error: { code: string; message: string; details?: Record<string, unknown> }
}
export type ApiEnvelope<T> = ApiSuccess<T> | ApiFailure
