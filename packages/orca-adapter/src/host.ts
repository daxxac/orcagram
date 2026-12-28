import path from 'node:path'
import type {
  AgentHost,
  AgentTypeInfo,
  CallerIdentity,
  DeliveryReceipt,
  DeliveryRequest,
  HostCapabilities,
  HostProbe,
  HostProject,
  HostSession,
  LaunchRequest,
  LaunchResult,
  SessionBinding,
  SessionVerdict,
  TerminalRef,
  Transcript,
  TranscriptEntry,
} from '@orcagram/core'
import {
  AGENT_STATES,
  type AgentState,
  type CallerContext,
  errorMessage,
  type HostEvent,
  type Logger,
  OrcagramError,
  stripRefsHeads,
} from '@orcagram/shared'
import { flag, type OrcaCli, OrcaCliError, safeId } from './cli.js'
import type {
  OrcaAgentRow,
  OrcaAgentShow,
  OrcaLaunchResult,
  OrcaProjectRow,
  OrcaReadResult,
  OrcaSendResult,
  OrcaStatus,
  OrcaTerminalRow,
  OrcaTranscript,
  OrcaWorktreeRow,
} from './orca-types.js'

/**
 * Resume runs through the Orca plugin worker: the CLI has no resume command, and only the plugin
 * hears the agent's own conversation id (`agent.status.changed`), which Orca's `agent.resume` takes.
 */
export interface PluginBridge {
  connected(): boolean
  resume(input: { workspaceId: string; agent: string; sessionId: string }): Promise<{
    terminalId: string | null
    started: boolean
  }>
}

export interface OrcaAgentHostOptions {
  cli: OrcaCli
  logger: Logger
  /**
   * Agent CLIs that keep typed input in their own queue while a turn runs, so a prompt sent
   * mid-turn waits for the turn instead of disturbing it.
   */
  nativeQueueAgents?: readonly string[]
  bridge?: PluginBridge
  now?: () => number
}

/** A conversation the plugin reported: what Orca's `agent.resume` takes to bring it back. */
interface Conversation {
  sessionId: string
  /** The agent running it; null while the plugin could not tell. */
  agent: string | null
  /** The workspace as Orca's host API names it. */
  workspaceId: string | null
  /**
   * The Orca session it belongs to: the one live in the pane when Orcagram first saw the
   * conversation there. A later session in the same pane never takes it over.
   */
  orcaSessionId: string | null
}

/** `HostSession.resumeRef` for Orca, as JSON. */
interface ResumeRef {
  workspaceId: string
  sessionId: string
}

const MAX_CONVERSATIONS = 2000

function parseResumeRef(text: string | null): ResumeRef | null {
  if (!text) return null
  const ref = JSON.parse(text) as Partial<ResumeRef>
  return typeof ref.workspaceId === 'string' && typeof ref.sessionId === 'string'
    ? { workspaceId: ref.workspaceId, sessionId: ref.sessionId }
    : null
}

interface Directory {
  projects: OrcaProjectRow[]
  worktrees: Map<string, OrcaWorktreeRow>
  repoToProject: Map<string, string>
  loadedAt: number
}

const DIRECTORY_MAX_AGE_MS = 60_000
/** A lookup that misses may reload the directory, but not more often than this. */
const DIRECTORY_MISS_RELOAD_MS = 10_000
const INTERRUPT_SETTLE_MS = 8_000
/** How `orca agent read` ends a text it cut (it serves the first 1200 characters of each). */
const TRANSCRIPT_CLIP_MARK = '\n… (truncated)'
/** Orca keeps at most this many characters of an agent's final words from its stop hook. */
const HOOK_MESSAGE_MAX = 8000

const KNOWN_STATES = new Set<string>(AGENT_STATES)

/**
 * The pane a terminal runs in (`tabId:leafId`, as in ORCA_PANE_KEY and agent rows). An orphaned
 * terminal — its tab not mounted in a window — is in its recorded pane; without one it has none.
 */
export function paneKeyOf(
  t: Pick<OrcaTerminalRow, 'tabId' | 'leafId' | 'orphaned' | 'recordedPaneKey'>,
): string | null {
  if (t.orphaned === true) return t.recordedPaneKey || null
  return t.tabId && t.leafId ? `${t.tabId}:${t.leafId}` : null
}

/** `<repoId>::<path>` → repoId; folder workspaces carry no repo id. */
export function repoIdOf(worktreeId: string | null | undefined): string | null {
  if (!worktreeId) return null
  const i = worktreeId.indexOf('::')
  return i > 0 ? worktreeId.slice(0, i) : null
}

export function worktreePathOf(worktreeId: string | null | undefined): string | null {
  if (!worktreeId) return null
  const i = worktreeId.indexOf('::')
  return i > 0 ? worktreeId.slice(i + 2) : null
}

/** Final words from a stop hook, as the transcript entry they are. */
function finalEntry(words: string): TranscriptEntry {
  return { role: 'assistant', text: words.trim(), clipped: words.length >= HOOK_MESSAGE_MAX }
}

function terminalRef(t: OrcaTerminalRow): TerminalRef | null {
  const paneKey = paneKeyOf(t)
  return paneKey ? { handle: t.handle, paneKey, incarnationId: t.incarnationId ?? null } : null
}

/**
 * A terminal Orcagram may type into: connected, writable and in a known pane. Orphaned terminals
 * qualify — a background tab that no window has mounted still runs its agent and takes input.
 */
function usable(t: OrcaTerminalRow): boolean {
  return t.connected === true && t.writable === true && paneKeyOf(t) !== null
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Orca, through its CLI. A session counts as live only while Orca places it in a pane whose
 * terminal is connected, writable and runs that agent; before typing, `verifySession` re-checks
 * both facts with `agent show` and `terminal show`.
 */
export class OrcaAgentHost implements AgentHost {
  readonly kind = 'orca'
  readonly displayName = 'Orca'
  private readonly cli: OrcaCli
  private readonly logger: Logger
  private readonly nativeQueue: readonly string[]
  private readonly bridge: PluginBridge | undefined
  private readonly now: () => number
  private directoryCache: Directory | null = null
  private directoryLoad: Promise<Directory> | null = null
  private lastMissReload = 0
  private readonly warnedStates = new Set<string>()
  /** Per terminal pane, the conversation the plugin last reported running there. */
  private readonly conversations = new Map<string, Conversation>()

  constructor(options: OrcaAgentHostOptions) {
    this.cli = options.cli
    this.logger = options.logger
    this.nativeQueue = options.nativeQueueAgents ?? ['claude', 'codex']
    this.bridge = options.bridge
    this.now = options.now ?? Date.now
  }

  capabilities(): HostCapabilities {
    return {
      deliver: true,
      readScreen: true,
      readTranscript: true,
      launch: true,
      resume: this.bridge?.connected() ?? false,
      interrupt: true,
      close: true,
      nativeQueueAgents: this.nativeQueue,
    }
  }

  async probe(): Promise<HostProbe> {
    try {
      const status = await this.cli.run<OrcaStatus>(['status'], { timeoutMs: 10_000 })
      const reachable = status.app?.running === true && status.runtime?.reachable === true
      return {
        reachable,
        version: status.runtime?.appVersion ?? null,
        error: reachable ? null : `Orca runtime is ${status.runtime?.state ?? 'not running'}`,
      }
    } catch (err) {
      return { reachable: false, version: null, error: errorMessage(err) }
    }
  }

  // ── Projects ──────────────────────────────────────────────────────────────────────────────────

  private async loadDirectory(): Promise<Directory> {
    const [projects, worktrees] = await Promise.all([
      this.cli.run<{ projects?: OrcaProjectRow[] }>(['project', 'list']),
      this.cli.run<{ worktrees?: OrcaWorktreeRow[]; truncated?: boolean }>([
        'worktree',
        'list',
        flag('limit', '10000'),
      ]),
    ])
    if (worktrees.truncated) this.logger.warn('Orca truncated the worktree list')
    const repoToProject = new Map<string, string>()
    for (const p of projects.projects ?? []) for (const r of p.sourceRepoIds ?? []) repoToProject.set(r, p.id)
    const byId = new Map<string, OrcaWorktreeRow>()
    for (const w of worktrees.worktrees ?? []) {
      byId.set(w.id, w)
      if (w.repoId && w.projectId && !repoToProject.has(w.repoId)) repoToProject.set(w.repoId, w.projectId)
    }
    return { projects: projects.projects ?? [], worktrees: byId, repoToProject, loadedAt: this.now() }
  }

  /** The project and worktree directory, reloaded when older than `maxAgeMs` (single flight). */
  private async directory(maxAgeMs = DIRECTORY_MAX_AGE_MS): Promise<Directory> {
    const cached = this.directoryCache
    if (cached && this.now() - cached.loadedAt <= maxAgeMs) return cached
    if (!this.directoryLoad) {
      this.directoryLoad = this.loadDirectory()
        .then((d) => {
          this.directoryCache = d
          return d
        })
        .finally(() => {
          this.directoryLoad = null
        })
    }
    return this.directoryLoad
  }

  /** Reloads the directory after a lookup missed, at most once per DIRECTORY_MISS_RELOAD_MS. */
  private async directoryAfterMiss(): Promise<Directory | null> {
    if (this.now() - this.lastMissReload < DIRECTORY_MISS_RELOAD_MS) return null
    this.lastMissReload = this.now()
    return this.directory(0)
  }

  /**
   * The project that claims the worktree's repository. A worktree row names its project too, but
   * Orca keeps the old id there after the project's id changed (a repository that got a GitHub
   * remote), so the row's own word counts only for a repository no project claims.
   */
  private projectOfWorktree(dir: Directory, worktreeId: string | null | undefined): string | null {
    if (!worktreeId) return null
    const w = dir.worktrees.get(worktreeId)
    const repoId = w?.repoId ?? repoIdOf(worktreeId)
    return (repoId ? dir.repoToProject.get(repoId) : undefined) ?? w?.projectId ?? null
  }

  async listProjects(): Promise<HostProject[]> {
    const dir = await this.directory(0)
    const paths = new Map<string, string[]>()
    for (const w of dir.worktrees.values()) {
      const projectId = this.projectOfWorktree(dir, w.id)
      if (!projectId || !w.path || w.isArchived) continue
      const list = paths.get(projectId) ?? []
      list.push(w.path)
      paths.set(projectId, list)
    }
    return dir.projects.map((p) => ({
      id: p.id,
      name: p.displayName?.trim() || p.id,
      paths: paths.get(p.id) ?? [],
      repoIds: p.sourceRepoIds ?? [],
      ...(p.hidden === undefined ? {} : { hidden: p.hidden }),
    }))
  }

  // ── Sessions ──────────────────────────────────────────────────────────────────────────────────

  private state(raw: string | undefined): AgentState {
    if (raw && KNOWN_STATES.has(raw)) return raw as AgentState
    // An unknown state never makes Orcagram type into an agent: treat it like an open dialog.
    const key = raw ?? '(none)'
    if (!this.warnedStates.has(key)) {
      this.warnedStates.add(key)
      this.logger.warn('unknown Orca agent state, treating it as blocked', { state: key })
    }
    return 'blocked'
  }

  private toSession(dir: Directory, a: OrcaAgentRow, t: OrcaTerminalRow | null): HostSession | null {
    if (!a.orcaSessionId || !a.agent) return null
    const worktreeId = a.worktreeId ?? t?.worktreeId ?? null
    const w = worktreeId ? dir.worktrees.get(worktreeId) : undefined
    const live = a.kind === 'terminal' && t !== null && usable(t) && t.agentIdentity === a.agent
    return {
      sessionId: a.orcaSessionId,
      agentType: a.agent,
      kind: a.kind === 'chat' ? 'chat' : 'terminal',
      state: this.state(a.state),
      projectId: this.projectOfWorktree(dir, worktreeId),
      worktreeId,
      worktreePath: t?.worktreePath || w?.path || worktreePathOf(worktreeId),
      workspaceName: a.workspace ?? w?.displayName ?? null,
      branch: stripRefsHeads(t?.branch || w?.branch),
      title: a.title?.trim() || null,
      lastAssistantMessage: a.lastAssistantMessage ?? null,
      updatedAt: a.updatedAt ?? 0,
      terminal: t ? terminalRef(t) : null,
      live,
      resumeRef: live && a.paneKey ? this.resumeRefOf(a.paneKey, a.orcaSessionId, a.agent) : null,
    }
  }

  /**
   * The conversation the plugin reported in the pane, if it is this agent's: a pane that ran
   * another agent before keeps that agent's report until the new one reports.
   */
  private resumeRefOf(paneKey: string, orcaSessionId: string, agent: string): string | null {
    const c = this.conversations.get(paneKey)
    if (!c || c.agent !== agent || !c.workspaceId) return null
    c.orcaSessionId ??= orcaSessionId
    if (c.orcaSessionId !== orcaSessionId) return null
    const ref: ResumeRef = { workspaceId: c.workspaceId, sessionId: c.sessionId }
    return JSON.stringify(ref)
  }

  private async snapshot(): Promise<{ agents: OrcaAgentRow[]; terminals: Map<string, OrcaTerminalRow> }> {
    const [agents, terminals] = await Promise.all([
      this.cli.run<{ agents?: OrcaAgentRow[] }>(['agent', 'list']),
      this.cli.run<{ terminals?: OrcaTerminalRow[] }>(['terminal', 'list', flag('limit', '10000')]),
    ])
    const byPane = new Map<string, OrcaTerminalRow>()
    for (const t of terminals.terminals ?? []) {
      const key = paneKeyOf(t)
      if (!key) continue
      // The terminal a window shows in the pane wins over an orphaned PTY recorded there earlier.
      const held = byPane.get(key)
      if (!held || (held.orphaned === true && t.orphaned !== true)) byPane.set(key, t)
    }
    return { agents: agents.agents ?? [], terminals: byPane }
  }

  /**
   * Terminal agents open in a live pane right now. Sleeping and exited agents are left out (Orca
   * keeps listing them as `done`); Orca chats are left out because nothing can be typed into them.
   */
  async listSessions(): Promise<HostSession[]> {
    const { agents, terminals } = await this.snapshot()
    let dir = await this.directory()
    const rows = agents.filter((a) => a.kind === 'terminal' && a.paneKey && terminals.has(a.paneKey))
    if (rows.some((a) => a.worktreeId && this.projectOfWorktree(dir, a.worktreeId) === null))
      dir = (await this.directoryAfterMiss()) ?? dir
    const sessions: HostSession[] = []
    for (const a of rows) {
      const s = this.toSession(dir, a, terminals.get(a.paneKey!) ?? null)
      if (s?.live) sessions.push(s)
    }
    return sessions
  }

  async resolveCaller(caller: CallerContext): Promise<CallerIdentity> {
    const env = caller.env
    const paneKey = env.ORCA_PANE_KEY || env.ORCA_AGENT_PANE || null
    const handle = env.ORCA_TERMINAL_HANDLE || null
    const hint =
      env.CLAUDECODE === '1' ? 'claude' : env.CODEX_SANDBOX ? 'codex' : env.GEMINI_CLI ? 'gemini' : null
    let dir = await this.directory()

    if (paneKey || handle) {
      const { agents, terminals } = await this.snapshot()
      const term =
        (paneKey ? terminals.get(paneKey) : undefined) ??
        [...terminals.values()].find((t) => t.handle === handle) ??
        null
      const pane = term ? paneKeyOf(term) : paneKey
      const row = agents.find((a) => a.kind === 'terminal' && a.paneKey === pane)
      const worktreeId = row?.worktreeId ?? term?.worktreeId ?? env.ORCA_WORKTREE_ID ?? null
      if (worktreeId && this.projectOfWorktree(dir, worktreeId) === null)
        dir = (await this.directoryAfterMiss()) ?? dir
      const session = row && term ? this.toSession(dir, row, term) : null
      const w = worktreeId ? dir.worktrees.get(worktreeId) : undefined
      return {
        projectId: session?.projectId ?? this.projectOfWorktree(dir, worktreeId),
        worktreeId,
        branch: session?.branch ?? stripRefsHeads(term?.branch || w?.branch),
        session: session?.live ? session : null,
        terminal: term ? terminalRef(term) : null,
        agentTypeHint: session?.agentType ?? term?.agentIdentity ?? hint,
      }
    }

    // Outside Orca terminals: the innermost known checkout that contains the working directory.
    const worktreeId = env.ORCA_WORKTREE_ID || env.ORCA_WORKSPACE_ID || null
    let w = worktreeId ? dir.worktrees.get(worktreeId) : undefined
    if (!w && caller.cwd) {
      const cwd = path.resolve(caller.cwd)
      const containing = [...dir.worktrees.values()]
        .filter((x) => x.path && isWithin(cwd, x.path))
        .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))
      w = containing[0]
    }
    return {
      projectId: w ? this.projectOfWorktree(dir, w.id) : this.projectOfWorktree(dir, worktreeId),
      worktreeId: w?.id ?? worktreeId,
      branch: stripRefsHeads(w?.branch),
      session: null,
      terminal: null,
      agentTypeHint: hint,
    }
  }

  private async showTerminal(handle: string): Promise<OrcaTerminalRow | null> {
    try {
      const r = await this.cli.run<{ terminal?: OrcaTerminalRow }>([
        'terminal',
        'show',
        flag('terminal', safeId(handle, 'terminal handle')),
      ])
      return r.terminal ?? null
    } catch (err) {
      if (err instanceof OrcaCliError && /terminal_(handle_stale|not_found|unknown)/.test(err.code))
        return null
      throw err
    }
  }

  /** The terminal of a pane: by its last known handle, else by looking the pane up. */
  private async terminalOfPane(paneKey: string, handle: string | null): Promise<OrcaTerminalRow | null> {
    if (handle) {
      const t = await this.showTerminal(handle)
      if (t && paneKeyOf(t) === paneKey) return t
    }
    const { terminals } = await this.snapshot()
    const listed = terminals.get(paneKey)
    // `terminal list` rows lack nothing `show` has for this check, but re-read for the freshest state.
    return listed ? await this.showTerminal(listed.handle) : null
  }

  async verifySession(binding: SessionBinding): Promise<SessionVerdict> {
    let show: OrcaAgentShow | null
    try {
      show = await this.cli.run<OrcaAgentShow>([
        'agent',
        'show',
        `orca_session_id:${safeId(binding.sessionId, 'session id')}`,
      ])
    } catch (err) {
      if (err instanceof OrcaCliError && err.code === 'agent_unknown') show = null
      else return { status: 'unknown', reason: errorMessage(err) }
    }

    try {
      const places = (show?.places ?? []).filter((p) => p.kind !== 'chat' && p.paneKey)
      const place = places.find((p) => p.paneKey === binding.paneKey) ?? places[0] ?? null
      if (!place) return await this.vacatedVerdict(binding)

      const handle = place.paneKey === binding.paneKey ? binding.terminalHandle : null
      const term = await this.terminalOfPane(place.paneKey!, handle)
      if (!term) return { status: 'unknown', reason: 'Orca places the session in a pane it does not list' }
      if (!usable(term)) return { status: 'unknown', reason: 'the terminal is not connected or not writable' }
      if (term.agentIdentity !== binding.agentType) {
        if (!term.agentIdentity)
          return { status: 'ended', reason: 'the agent is no longer running in its terminal' }
        return { status: 'replaced', reason: `the pane now runs ${term.agentIdentity}`, current: null }
      }
      const dir = await this.directory()
      const session = this.toSession(dir, { ...place, orcaSessionId: binding.sessionId }, term)
      if (!session) return { status: 'unknown', reason: 'Orca returned an incomplete session' }
      return place.paneKey === binding.paneKey ? { status: 'live', session } : { status: 'moved', session }
    } catch (err) {
      return { status: 'unknown', reason: errorMessage(err) }
    }
  }

  /** The session is not open anywhere: say whether its pane now runs another agent session. */
  private async vacatedVerdict(binding: SessionBinding): Promise<SessionVerdict> {
    if (!binding.paneKey) return { status: 'ended', reason: 'the agent is not running' }
    const current = (await this.listSessions()).find((s) => s.terminal?.paneKey === binding.paneKey) ?? null
    if (current) return { status: 'replaced', reason: 'another agent session runs in the pane', current }
    return { status: 'ended', reason: 'the agent is not running' }
  }

  // ── Input ─────────────────────────────────────────────────────────────────────────────────────

  async deliver(request: DeliveryRequest): Promise<DeliveryReceipt> {
    const t = request.session.terminal
    if (!t) throw new OrcagramError('session_unavailable', 'The session has no terminal')
    const handle = safeId(t.handle, 'terminal handle')
    if (request.interrupt) await this.interruptAndSettle(request.session)
    const args = ['terminal', 'send', flag('terminal', handle), flag('text', request.text), '--enter']
    const observe = Math.max(0, Math.min(30, Math.round(request.observeSec ?? 0)))
    if (observe > 0) args.push(flag('wait-submit', String(observe)))
    const r = await this.cli.run<OrcaSendResult>(args, { timeoutMs: (observe + 20) * 1000 })
    const prompt = r.send?.prompt
    const accepted = r.send?.accepted === true
    return {
      accepted,
      stages: prompt?.stages ?? (accepted ? ['input_accepted'] : []),
      observation: !prompt ? 'unknown' : prompt.observation === 'unsupported' ? 'unsupported' : 'supported',
      provider: prompt?.provider ?? null,
      requestId: prompt?.requestId ?? r.mutation?.requestId ?? null,
      processIncarnation: prompt?.processIncarnation ?? null,
      warnings: r.warnings ?? [],
    }
  }

  /**
   * Interrupts the running turn, then waits (bounded) for the agent to leave `working` so the
   * prompt that follows starts a fresh turn instead of joining the agent's input queue.
   */
  private async interruptAndSettle(session: HostSession): Promise<void> {
    await this.sendInterrupt(session)
    const deadline = this.now() + INTERRUPT_SETTLE_MS
    while (this.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500))
      const show = await this.cli
        .run<OrcaAgentShow>(['agent', 'show', `orca_session_id:${safeId(session.sessionId, 'session id')}`])
        .catch((err: unknown) => {
          this.logger.debug('agent show failed while waiting for the interrupt', { err })
          return null
        })
      // An unanswered poll says nothing about the agent: keep waiting until the deadline.
      if (!show) continue
      const place = show?.places?.find((p) => p.paneKey === session.terminal?.paneKey)
      if (place?.state !== 'working') return
    }
    this.logger.info('agent still working after interrupt; the prompt joins its input queue', {
      sessionId: session.sessionId,
    })
  }

  private async sendInterrupt(session: HostSession): Promise<void> {
    const t = session.terminal
    if (!t) throw new OrcagramError('session_unavailable', 'The session has no terminal')
    await this.cli.run<OrcaSendResult>([
      'terminal',
      'send',
      flag('terminal', safeId(t.handle, 'terminal handle')),
      '--interrupt',
    ])
  }

  async readScreen(session: HostSession, maxLines = 60): Promise<string[]> {
    const t = session.terminal
    if (!t) return []
    const limit = Math.max(1, Math.min(500, Math.round(maxLines)))
    const r = await this.cli.run<OrcaReadResult>([
      'terminal',
      'read',
      flag('terminal', safeId(t.handle, 'terminal handle')),
      '--screen',
      flag('limit', String(limit)),
    ])
    return r.terminal?.tail ?? []
  }

  async readTranscript(sessionId: string, limit = 20): Promise<Transcript> {
    const n = Math.max(1, Math.min(100, Math.round(limit)))
    let r: OrcaTranscript
    try {
      r = await this.cli.run<OrcaTranscript>([
        'agent',
        'read',
        `orca_session_id:${safeId(sessionId, 'session id')}`,
        flag('limit', String(n)),
      ])
    } catch (err) {
      if (!(err instanceof OrcaCliError && err.code === 'agent_no_transcript')) throw err
      // Orca reads the records of some agent CLIs only (not Antigravity's or Cursor's, say). Of the
      // others it knows the final words of the latest turn: that is all of the conversation there is.
      const words = (await this.finalWords(sessionId)).find((w) => w.trim())
      return { state: 'unknown', entries: words ? [finalEntry(words)] : [] }
    }
    const entries: TranscriptEntry[] = []
    for (const e of r.entries ?? []) {
      if (e.kind === 'tool') {
        entries.push({ role: 'tool', text: '', clipped: false })
        continue
      }
      if (e.kind !== 'message') continue
      const raw = e.text ?? ''
      const clipped = raw.endsWith(TRANSCRIPT_CLIP_MARK)
      const text = (clipped ? raw.slice(0, -TRANSCRIPT_CLIP_MARK.length) : raw).trim()
      const role = e.role === 'user' || e.role === 'assistant' || e.role === 'system' ? e.role : 'tool'
      if (text) entries.push({ role, text, clipped })
      // Words that came with tool calls are a step of the turn, not its end.
      if (Array.isArray(e.tools) && e.tools.length > 0)
        entries.push({ role: 'tool', text: '', clipped: false })
    }
    const last = entries.at(-1)
    if (last?.role === 'assistant' && last.clipped) await this.completeFinalWords(sessionId, last)
    const state = r.state === 'done' ? 'done' : r.state === 'working' ? 'working' : 'unknown'
    return { state, entries }
  }

  /**
   * The agent's final words as its stop hook gave them to Orca, one per row of the session
   * (`agent list`: also for an agent that is not open, unlike `agent show`).
   */
  private async finalWords(sessionId: string): Promise<string[]> {
    const list = await this.cli.run<{ agents?: OrcaAgentRow[] }>(['agent', 'list'])
    return (list.agents ?? [])
      .filter((a) => a.orcaSessionId === sessionId)
      .map((a) => a.lastAssistantMessage ?? '')
  }

  /**
   * Orca's transcript gives only the start of a long text, but Orca also keeps the final words
   * whole from the stop hook. Those begin with the start the transcript gave when they are the
   * same words.
   */
  private async completeFinalWords(sessionId: string, entry: TranscriptEntry): Promise<void> {
    const known = await this.finalWords(sessionId).catch((err: unknown) => {
      this.logger.debug('agent list failed; the final words stay cut', { sessionId, err })
      return []
    })
    const words = known.find((w) => w.trim().startsWith(entry.text))
    if (words) Object.assign(entry, finalEntry(words))
  }

  async listAgentTypes(projectId?: string): Promise<AgentTypeInfo[]> {
    const args = ['agent', 'installed']
    const worktree = projectId ? await this.mainWorktree(projectId) : null
    if (worktree) args.push(flag('worktree', `id:${worktree.id}`))
    const r = await this.cli.run<{ agents?: Array<{ id: string; name?: string; default?: boolean }> }>(args)
    return (r.agents ?? []).map((a) => ({ id: a.id, name: a.name ?? a.id, isDefault: a.default === true }))
  }

  /** The project's main checkout, else its most recently used worktree. */
  private async mainWorktree(projectId: string): Promise<OrcaWorktreeRow | null> {
    const pick = (dir: Directory) => {
      const all = [...dir.worktrees.values()].filter(
        (w) => !w.isArchived && this.projectOfWorktree(dir, w.id) === projectId,
      )
      return all.find((w) => w.id.includes('::') && w.path && w.displayName === 'main') ?? all[0] ?? null
    }
    const found = pick(await this.directory())
    if (found) return found
    const reloaded = await this.directoryAfterMiss()
    return reloaded ? pick(reloaded) : null
  }

  async launchAgent(request: LaunchRequest): Promise<LaunchResult> {
    const worktreeId = request.worktreeId ?? (await this.mainWorktree(request.projectId))?.id
    if (!worktreeId)
      throw new OrcagramError('not_found', `No workspace of project ${request.projectId} is known`)
    const args = [
      'agent',
      'launch',
      flag('agent', safeId(request.agentType, 'agent')),
      flag('worktree', `id:${worktreeId}`),
      flag('surface', 'terminal'),
    ]
    if (request.prompt?.trim()) args.push(flag('prompt', request.prompt))
    const r = await this.cli.run<OrcaLaunchResult>(args, { timeoutMs: 60_000 })
    return {
      terminalHandle: r.outcome?.handle ?? null,
      paneKey: r.outcome?.paneKey ?? null,
      // A terminal agent has no Orca session id until it first reports.
      sessionId: null,
    }
  }

  async resumeSession(
    binding: SessionBinding & {
      projectId: string | null
      worktreeId: string | null
      resumeRef: string | null
    },
  ): Promise<LaunchResult> {
    if (!this.bridge?.connected())
      throw new OrcagramError('unsupported', 'Resuming needs the Orcagram plugin running in Orca')
    const ref = parseResumeRef(binding.resumeRef)
    if (!ref)
      throw new OrcagramError(
        'unsupported',
        'Orca never reported this conversation to the Orcagram plugin (it ran while the plugin was off), so it can be resumed only from Orca',
      )
    const r = await this.bridge.resume({
      workspaceId: ref.workspaceId,
      agent: binding.agentType,
      sessionId: ref.sessionId,
    })
    return { terminalHandle: r.terminalId, paneKey: null, sessionId: null }
  }

  async stopSession(session: HostSession, mode: 'interrupt' | 'close'): Promise<void> {
    if (mode === 'interrupt') {
      await this.sendInterrupt(session)
      return
    }
    const t = session.terminal
    if (!t) throw new OrcagramError('session_unavailable', 'The session has no terminal')
    await this.cli.run(['terminal', 'close', flag('terminal', safeId(t.handle, 'terminal handle'))])
  }

  /**
   * Orca learns agent states (working, waiting, done) from hooks it installs into each agent CLI;
   * without them every agent looks idle. Reported by `doctor`.
   */
  async hookStatus(): Promise<{ enabled: boolean; agents: Array<{ agent: string; installed: boolean }> }> {
    const r = await this.cli.run<{
      enabled?: boolean
      statuses?: Array<{ agent: string; state?: string; managedHooksPresent?: boolean }>
    }>(['agent', 'hooks', 'status'])
    return {
      enabled: r.enabled === true,
      agents: (r.statuses ?? [])
        .filter((x) => x.state !== 'not_installed')
        .map((x) => ({ agent: x.agent, installed: x.managedHooksPresent === true })),
    }
  }

  ingestEvents(events: HostEvent[]): void {
    for (const e of events) {
      if (e.type === 'projects.changed' || e.type.startsWith('workspace.')) this.directoryCache = null
      if (e.type === 'agent.status.changed' && e.sessionId) {
        const known = this.conversations.get(e.paneKey)
        // Same conversation: learn what the earlier report lacked. Another one: it replaces the
        // pane's entry outright, so the previous conversation is never handed to a new session.
        const next: Conversation =
          known?.sessionId === e.sessionId
            ? { ...known, agent: e.agent ?? known.agent, workspaceId: e.workspaceId ?? known.workspaceId }
            : {
                sessionId: e.sessionId,
                agent: e.agent ?? null,
                workspaceId: e.workspaceId ?? null,
                orcaSessionId: null,
              }
        // Re-inserted, so the map stays ordered by the latest report and drops the oldest panes.
        this.conversations.delete(e.paneKey)
        this.conversations.set(e.paneKey, next)
        if (this.conversations.size > MAX_CONVERSATIONS)
          this.conversations.delete(this.conversations.keys().next().value!)
      }
    }
  }
}
