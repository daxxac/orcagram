/**
 * Shapes of the `orca … --json` results this adapter reads, as Orca 1.4.279 returns them. Only the
 * fields Orcagram uses are typed; everything is optional where Orca omits it on some rows.
 */

export interface OrcaProjectRow {
  id: string
  displayName?: string | null
  kind?: string
  sourceRepoIds?: string[]
  hidden?: boolean
}

export interface OrcaWorktreeRow {
  /** `<repoId>::<path>` for Git worktrees, `folder:<id>` for folder workspaces. */
  id: string
  repoId?: string | null
  projectId?: string | null
  path?: string | null
  branch?: string | null
  displayName?: string | null
  isArchived?: boolean
  hostId?: string | null
}

export interface OrcaAgentRow {
  /** Missing until a terminal agent first reports to Orca. */
  orcaSessionId?: string | null
  kind?: string
  agent?: string | null
  state?: string
  worktreeId?: string | null
  workspace?: string | null
  repo?: string | null
  hostId?: string | null
  /** `tabId:leafId` for terminal agents. */
  paneKey?: string | null
  title?: string | null
  lastAssistantMessage?: string | null
  updatedAt?: number
}

export interface OrcaTerminalRow {
  handle: string
  incarnationId?: string | null
  /**
   * The pane recorded for the PTY does not hold it in Orca's live layout right now — typically a
   * background tab no window has mounted yet. The PTY still runs and takes input; `terminal list`
   * then reports `pty:<ptyId>` as tab and leaf, and the pane is in `recordedPaneKey`.
   */
  orphaned?: boolean
  /** The pane of an orphaned terminal (`tabId:leafId`), when Orca still knows it. */
  recordedPaneKey?: string | null
  worktreeId?: string | null
  worktreePath?: string | null
  branch?: string | null
  tabId?: string | null
  leafId?: string | null
  title?: string | null
  connected?: boolean
  writable?: boolean
  /** The agent CLI Orca detects in the terminal right now (`claude`, `codex`, …), null for a shell. */
  agentIdentity?: string | null
}

export interface OrcaAgentShow {
  orcaSessionId?: string
  kind?: string
  /** Where the session is open right now; empty once the agent has exited. */
  places?: OrcaAgentRow[]
}

export interface OrcaPromptReceipt {
  requestId?: string
  stages?: string[]
  provider?: string
  observation?: string
  processIncarnation?: string
}

export interface OrcaSendResult {
  send?: { handle?: string; accepted?: boolean; bytesWritten?: number; prompt?: OrcaPromptReceipt }
  mutation?: { requestId?: string; replayed?: boolean }
  warnings?: string[]
}

export interface OrcaReadResult {
  terminal?: { handle?: string; status?: string; tail?: string[] }
}

export interface OrcaTranscript {
  /** The latest turn the record shows: `working` or `done`; absent when Orca cannot tell. */
  state?: string
  /** Terminal agents attach their tool calls to a message; chat agents list them as `tool` entries. */
  entries?: Array<{ kind?: string; role?: string; text?: string | null; tools?: unknown[] }>
}

export interface OrcaLaunchResult {
  outcome?: { kind?: string; handle?: string; paneKey?: string }
  worktreeId?: string
  receipt?: { detail?: string }
  operationId?: string
}

export interface OrcaStatus {
  app?: { running?: boolean }
  runtime?: { state?: string; reachable?: boolean; appVersion?: string }
}
