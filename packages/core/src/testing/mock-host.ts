import type { CallerContext, HostEvent } from '@orcagram/shared'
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
  Transcript,
  TranscriptEntry,
} from '../ports/agent-host.js'

export interface DeliveredText {
  sessionId: string
  paneKey: string
  text: string
  interrupt: boolean
}

let counter = 0

/**
 * In-memory agent host. Tests and the demo drive it directly: add projects and sessions, change
 * their state, end them, or make a pane run something else. Verification mirrors the real Orca
 * adapter: a session is deliverable only while it is live in the same pane.
 */
export class MockAgentHost implements AgentHost {
  readonly kind = 'mock'
  readonly displayName = 'Mock host'
  readonly projects: HostProject[] = []
  readonly sessions = new Map<string, HostSession>()
  readonly delivered: DeliveredText[] = []
  readonly launched: LaunchRequest[] = []
  readonly stopped: Array<{ sessionId: string; mode: 'interrupt' | 'close' }> = []
  readonly resumed: string[] = []
  readonly screens = new Map<string, string[]>()
  readonly transcripts = new Map<string, TranscriptEntry[]>()
  /** State of each transcript's latest turn; `unknown` when a test does not say. */
  readonly turnStates = new Map<string, Transcript['state']>()
  private activity = 0
  /** Orca names a launched agent's session only once the agent reports in; tests can wait like it. */
  launchReportsSession = true
  /**
   * Sessions of agents that have not reported in yet: Orca knows their terminal (`resolveCaller`
   * finds it) but lists no session for it. `report` ends that.
   */
  readonly unreported = new Set<string>()
  /** Sessions whose terminal does not tell which agent runs in it (no agent type hint). */
  readonly unidentified = new Set<string>()
  private readonly listHolds: Array<Promise<void>> = []
  readonly events: HostEvent[] = []
  reachable = true
  caps: HostCapabilities = {
    deliver: true,
    readScreen: true,
    readTranscript: true,
    launch: true,
    resume: false,
    interrupt: true,
    close: true,
    nativeQueueAgents: ['claude', 'codex'],
  }
  agentTypes: AgentTypeInfo[] = [
    { id: 'claude', name: 'Claude Code', isDefault: true },
    { id: 'codex', name: 'Codex', isDefault: false },
  ]

  capabilities(): HostCapabilities {
    return this.caps
  }

  async probe(): Promise<HostProbe> {
    return { reachable: this.reachable, version: 'mock', error: this.reachable ? null : 'unreachable' }
  }

  addProject(id: string, name: string, path = `/work/${name}`): HostProject {
    const project: HostProject = { id, name, paths: [path], repoIds: [id] }
    this.projects.push(project)
    return project
  }

  removeProject(id: string): void {
    const i = this.projects.findIndex((p) => p.id === id)
    if (i >= 0) this.projects.splice(i, 1)
  }

  addSession(input: Partial<HostSession> & { agentType: string; projectId: string }): HostSession {
    counter++
    const sessionId = input.sessionId ?? `sess-${counter}`
    const session: HostSession = {
      sessionId,
      agentType: input.agentType,
      kind: input.kind ?? 'terminal',
      state: input.state ?? 'done',
      projectId: input.projectId,
      worktreeId: input.worktreeId ?? `${input.projectId}::main`,
      worktreePath: input.worktreePath ?? `/work/${input.projectId}`,
      workspaceName: input.workspaceName ?? 'main',
      branch: input.branch ?? 'main',
      title: input.title ?? null,
      lastAssistantMessage: input.lastAssistantMessage ?? null,
      updatedAt: this.tick(),
      terminal:
        input.terminal === undefined
          ? {
              handle: `term_${counter}`,
              paneKey: `tab${counter}:leaf${counter}`,
              incarnationId: `inc${counter}`,
            }
          : input.terminal,
      live: input.live ?? true,
      resumeRef: input.resumeRef ?? null,
    }
    this.sessions.set(sessionId, session)
    return session
  }

  setState(sessionId: string, state: HostSession['state']): void {
    const s = this.require(sessionId)
    this.sessions.set(sessionId, { ...s, state, updatedAt: this.tick() })
  }

  /** The agent takes up a turn (Orca reports it working). */
  startTurn(sessionId: string): void {
    this.turnStates.set(sessionId, 'working')
    this.setState(sessionId, 'working')
  }

  /**
   * The agent ends its turn on `answer`, after `steps` tool calls; `clipped` when the transcript
   * gives only that start of it, `background` when something it started goes on running: then the
   * host still reports it working, as Orca does.
   */
  finishTurn(
    sessionId: string,
    answer: string,
    opts: { steps?: number; clipped?: boolean; background?: boolean } = {},
  ): void {
    const entries = this.transcripts.get(sessionId) ?? []
    for (let i = 0; i < (opts.steps ?? 1); i++) entries.push({ role: 'tool', text: '', clipped: false })
    entries.push({ role: 'assistant', text: answer, clipped: opts.clipped ?? false })
    this.transcripts.set(sessionId, entries)
    this.turnStates.set(sessionId, 'done')
    this.sessions.set(sessionId, { ...this.require(sessionId), lastAssistantMessage: answer })
    this.setState(sessionId, opts.background ? 'working' : 'done')
  }

  /** The user types `text` straight into the agent's terminal. */
  typeInTerminal(sessionId: string, text: string): void {
    const entries = this.transcripts.get(sessionId) ?? []
    entries.push({ role: 'user', text, clipped: false })
    this.transcripts.set(sessionId, entries)
  }

  /** Strictly increasing activity time, like Orca's `updatedAt`. */
  private tick(): number {
    this.activity = Math.max(Date.now(), this.activity + 1)
    return this.activity
  }

  /** The agent exits; the pane keeps a plain shell. */
  endSession(sessionId: string): void {
    const s = this.require(sessionId)
    this.sessions.set(sessionId, { ...s, live: false, state: 'done' })
  }

  /** A different agent session now occupies the pane (e.g. `/clear` or a new agent). */
  replaceInPane(sessionId: string, next: { agentType: string; sessionId?: string }): HostSession {
    const old = this.require(sessionId)
    this.endSession(sessionId)
    return this.addSession({
      agentType: next.agentType,
      sessionId: next.sessionId,
      projectId: old.projectId ?? 'unknown',
      branch: old.branch,
      terminal: old.terminal,
    })
  }

  private require(sessionId: string): HostSession {
    const s = this.sessions.get(sessionId)
    if (!s) throw new Error(`mock: unknown session ${sessionId}`)
    return s
  }

  private assertReachable(): void {
    if (!this.reachable) throw new Error('mock host unreachable')
  }

  async listProjects(): Promise<HostProject[]> {
    this.assertReachable()
    return this.projects.map((p) => ({ ...p }))
  }

  /** The agent reports in: Orca now lists its session. */
  report(sessionId: string): void {
    this.unreported.delete(sessionId)
  }

  /**
   * Makes the next listSessions read the sessions as they are now but answer only once the
   * returned function is called (to stage a slow listing overtaken by a newer one).
   */
  holdNextList(): () => void {
    let release!: () => void
    this.listHolds.push(
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    return () => release()
  }

  async listSessions(): Promise<HostSession[]> {
    this.assertReachable()
    const listed = [...this.sessions.values()]
      .filter((s) => s.live && !this.unreported.has(s.sessionId))
      .map((s) => ({ ...s }))
    const hold = this.listHolds.shift()
    if (hold) await hold
    return listed
  }

  async resolveCaller(caller: CallerContext): Promise<CallerIdentity> {
    this.assertReachable()
    const pane = caller.env.ORCA_PANE_KEY
    const inPane = [...this.sessions.values()].find((s) => s.live && s.terminal?.paneKey === pane) ?? null
    const session = inPane && !this.unreported.has(inPane.sessionId) ? inPane : null
    const project = session
      ? this.projects.find((p) => p.id === session.projectId)
      : this.projects.find(
          (p) => caller.cwd !== undefined && p.paths.some((path) => caller.cwd!.startsWith(path)),
        )
    return {
      projectId: session?.projectId ?? project?.id ?? null,
      worktreeId: session?.worktreeId ?? null,
      branch: session?.branch ?? null,
      session: session ? { ...session } : null,
      terminal: inPane?.terminal ?? null,
      agentTypeHint: inPane && !this.unidentified.has(inPane.sessionId) ? inPane.agentType : null,
    }
  }

  /** Makes every delivery throw, as a terminal that refuses input would. */
  failDeliveries = false

  private verifyGate: Promise<void> | null = null
  /** verifySession calls waiting on `holdVerify`. */
  verifying = 0

  /** Makes verifySession wait until the returned function is called (to stage races). */
  holdVerify(): () => void {
    let release!: () => void
    this.verifyGate = new Promise<void>((resolve) => {
      release = resolve
    })
    return () => {
      this.verifyGate = null
      release()
    }
  }

  async verifySession(binding: SessionBinding): Promise<SessionVerdict> {
    if (this.verifyGate) {
      this.verifying++
      try {
        await this.verifyGate
      } finally {
        this.verifying--
      }
    }
    if (!this.reachable) return { status: 'unknown', reason: 'mock host unreachable' }
    const session = this.sessions.get(binding.sessionId)
    if (session?.live && session.agentType === binding.agentType && session.terminal) {
      if (session.terminal.paneKey === binding.paneKey) return { status: 'live', session: { ...session } }
      return { status: 'moved', session: { ...session } }
    }
    const occupant = [...this.sessions.values()].find(
      (s) => s.live && s.terminal?.paneKey === binding.paneKey,
    )
    if (occupant)
      return { status: 'replaced', reason: 'another session runs in the pane', current: { ...occupant } }
    return { status: 'ended', reason: 'the agent is not running' }
  }

  async deliver(request: DeliveryRequest): Promise<DeliveryReceipt> {
    this.assertReachable()
    const s = this.require(request.session.sessionId)
    if (!s.live || !s.terminal) throw new Error('mock: delivery to a dead session')
    if (this.failDeliveries) throw new Error('mock: the terminal refused the input')
    this.delivered.push({
      sessionId: s.sessionId,
      paneKey: s.terminal.paneKey,
      text: request.text,
      interrupt: request.interrupt ?? false,
    })
    // The agent's transcript records what it was given.
    this.typeInTerminal(s.sessionId, request.text)
    return {
      accepted: true,
      stages: ['input_accepted', 'turn_started'],
      observation: 'supported',
      provider: s.agentType,
      requestId: `req-${this.delivered.length}`,
      processIncarnation: s.terminal.incarnationId,
      warnings: [],
    }
  }

  async readScreen(session: HostSession): Promise<string[]> {
    return this.screens.get(session.sessionId) ?? []
  }

  async readTranscript(sessionId: string, limit = 20): Promise<Transcript> {
    const entries = this.transcripts.get(sessionId) ?? []
    return { state: this.turnStates.get(sessionId) ?? 'unknown', entries: entries.slice(-limit) }
  }

  async listAgentTypes(): Promise<AgentTypeInfo[]> {
    return this.agentTypes
  }

  async launchAgent(request: LaunchRequest): Promise<LaunchResult> {
    this.assertReachable()
    this.launched.push(request)
    const session = this.addSession({
      agentType: request.agentType,
      projectId: request.projectId,
      state: 'working',
    })
    return {
      terminalHandle: session.terminal!.handle,
      paneKey: session.terminal!.paneKey,
      sessionId: this.launchReportsSession ? session.sessionId : null,
    }
  }

  async resumeSession(binding: SessionBinding & { projectId: string | null }): Promise<LaunchResult> {
    this.resumed.push(binding.sessionId)
    const s = this.require(binding.sessionId)
    this.sessions.set(s.sessionId, { ...s, live: true, state: 'done' })
    return {
      terminalHandle: s.terminal?.handle ?? null,
      paneKey: s.terminal?.paneKey ?? null,
      sessionId: s.sessionId,
    }
  }

  async stopSession(session: HostSession, mode: 'interrupt' | 'close'): Promise<void> {
    this.stopped.push({ sessionId: session.sessionId, mode })
    if (mode === 'close') this.endSession(session.sessionId)
    else this.setState(session.sessionId, 'done')
  }

  ingestEvents(events: HostEvent[]): void {
    this.events.push(...events)
  }
}
