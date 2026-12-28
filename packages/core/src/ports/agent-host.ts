import type { AgentState, CallerContext, HostEvent } from '@orcagram/shared'

/**
 * AgentHost — the environment that runs AI agents (Orca today; tmux, plain Claude Code or Codex
 * tomorrow). The core never talks to Orca directly: every operation goes through this port.
 */

export interface HostProject {
  /** Stable id from the host, e.g. `github:owner/repo` or `repo:<uuid>` in Orca. */
  id: string
  name: string
  /** Absolute checkout paths on this machine (used to map a working directory to a project). */
  paths: string[]
  /** Host-internal repository ids that belong to the project. */
  repoIds: string[]
  /** Hidden from the host's sidebar (known only when the host exposes it). */
  hidden?: boolean
}

export interface TerminalRef {
  handle: string
  /** `tabId:leafId` in Orca — identifies the pane, survives agent restarts inside it. */
  paneKey: string
  /** Process incarnation of the terminal; changes when the PTY is restarted. */
  incarnationId: string | null
}

export interface HostSession {
  /** Host session id (Orca session id). New on `/clear` for terminal agents. */
  sessionId: string
  /** Agent CLI id: `claude`, `codex`, `antigravity`, … */
  agentType: string
  kind: 'terminal' | 'chat'
  state: AgentState
  projectId: string | null
  worktreeId: string | null
  worktreePath: string | null
  workspaceName: string | null
  branch: string | null
  title: string | null
  /**
   * What the agent said last when a turn ended. It stands until the next turn ends, so new words
   * mean a turn has ended, also while `state` stays `working` (see `SessionChanges.spoke`).
   */
  lastAssistantMessage: string | null
  updatedAt: number
  terminal: TerminalRef | null
  /** Open in a live terminal pane right now (not asleep, not exited). */
  live: boolean
  /**
   * What the host resumes this conversation by, once the host has reported it (opaque to the
   * core; for Orca, the agent's own conversation id and its workspace). Null until then.
   */
  resumeRef: string | null
}

/** What the daemon knows about the process that called `notify`/`ask`. */
export interface CallerIdentity {
  projectId: string | null
  worktreeId: string | null
  branch: string | null
  /** The live agent session the caller runs in, if any. */
  session: HostSession | null
  terminal: TerminalRef | null
  agentTypeHint: string | null
}

/** Everything needed to re-verify a session before typing into it. */
export interface SessionBinding {
  sessionId: string
  agentType: string
  paneKey: string | null
  terminalHandle: string | null
  incarnationId: string | null
}

export type SessionVerdict =
  | { status: 'live'; session: HostSession }
  /** Same session, now open in another pane (resumed elsewhere). Safe to deliver there. */
  | { status: 'moved'; session: HostSession }
  /** The session is not open anywhere (agent exited or the pane closed). */
  | { status: 'ended'; reason: string }
  /** The pane now runs something else (another conversation, another agent, or a bare shell). */
  | { status: 'replaced'; reason: string; current: HostSession | null }
  /** The host could not answer; nothing may be sent. */
  | { status: 'unknown'; reason: string }

export interface DeliveryRequest {
  session: HostSession
  text: string
  /** Interrupt the running turn first. Only on an explicit user request. */
  interrupt?: boolean
  /** Seconds to observe the prompt being submitted (0 = return after acceptance). */
  observeSec?: number
}

export interface DeliveryReceipt {
  accepted: boolean
  /** Host-reported stages such as `input_accepted`, `turn_started`. */
  stages: string[]
  /** Whether the host can observe that the agent actually took the prompt. */
  observation: 'supported' | 'unsupported' | 'unknown'
  provider: string | null
  requestId: string | null
  processIncarnation: string | null
  warnings: string[]
}

export interface TranscriptEntry {
  role: 'user' | 'assistant' | 'tool' | 'system'
  /** Empty for a tool step that said nothing. */
  text: string
  /** The host gave only the start of the text. */
  clipped: boolean
}

/** An agent's own record of its conversation. */
export interface Transcript {
  /** The latest turn: `done` only when the host knows it finished; `unknown` when it cannot tell. */
  state: 'working' | 'done' | 'unknown'
  /**
   * The newest entries, oldest first. Tool steps are included, so a turn that ended on the agent's
   * words ends on an assistant entry.
   */
  entries: TranscriptEntry[]
}

export interface AgentTypeInfo {
  id: string
  name: string
  isDefault: boolean
}

export interface HostCapabilities {
  deliver: boolean
  readScreen: boolean
  readTranscript: boolean
  launch: boolean
  resume: boolean
  interrupt: boolean
  close: boolean
  /** Agent types whose CLI buffers typed input while a turn runs (their own input queue). */
  nativeQueueAgents: readonly string[]
}

export interface HostProbe {
  reachable: boolean
  version: string | null
  error: string | null
}

export interface LaunchRequest {
  projectId: string
  agentType: string
  prompt?: string
  /** Specific workspace; defaults to the project's main checkout. */
  worktreeId?: string
}

export interface LaunchResult {
  terminalHandle: string | null
  paneKey: string | null
  sessionId: string | null
}

export interface AgentHost {
  readonly kind: string
  readonly displayName: string
  capabilities(): HostCapabilities
  probe(): Promise<HostProbe>
  listProjects(): Promise<HostProject[]>
  /** Agent sessions known to the host, live or recently finished. */
  listSessions(): Promise<HostSession[]>
  resolveCaller(caller: CallerContext): Promise<CallerIdentity>
  verifySession(binding: SessionBinding): Promise<SessionVerdict>
  deliver(request: DeliveryRequest): Promise<DeliveryReceipt>
  readScreen(session: HostSession, maxLines?: number): Promise<string[]>
  readTranscript(sessionId: string, limit?: number): Promise<Transcript>
  listAgentTypes(projectId?: string): Promise<AgentTypeInfo[]>
  launchAgent(request: LaunchRequest): Promise<LaunchResult>
  /** Resumes an ended session by the `resumeRef` its host reported while it ran. */
  resumeSession(
    binding: SessionBinding & {
      projectId: string | null
      worktreeId: string | null
      resumeRef: string | null
    },
  ): Promise<LaunchResult>
  stopSession(session: HostSession, mode: 'interrupt' | 'close'): Promise<void>
  /** Push events (for example from the Orca plugin bridge). Pollers still run without it. */
  ingestEvents?(events: HostEvent[]): void
}
