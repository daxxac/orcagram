import type { Logger } from '@orcagram/shared'
import { Coalescer } from './coalesce.js'
import type { AgentHost, HostSession, SessionBinding } from './ports/agent-host.js'
import type { Store, StoredSession } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'

export interface SessionChanges {
  started: StoredSession[]
  ended: StoredSession[]
  stateChanged: StoredSession[]
  /** Live sessions at rest whose host reported new activity: a turn has ended. */
  turnEnded: StoredSession[]
  /**
   * Live sessions the host still reports working, with new last words. A host goes on reporting an
   * agent as working while something it left in the background runs (Orca does, for a background
   * command or a monitor, for hours), so its turn may well have ended: its transcript tells.
   */
  spoke: StoredSession[]
  /**
   * Live sessions whose last turn is not news: seen at rest for the first time, or found working
   * when Orcagram starts, with words that may date from before.
   */
  baseline: StoredSession[]
  changed: boolean
}

export function toBinding(
  s: Pick<StoredSession, 'sessionId' | 'agentType' | 'paneKey' | 'terminalHandle' | 'incarnationId'>,
): SessionBinding {
  return {
    sessionId: s.sessionId,
    agentType: s.agentType,
    paneKey: s.paneKey,
    terminalHandle: s.terminalHandle,
    incarnationId: s.incarnationId,
  }
}

export function storedFromHost(hs: HostSession, previous: StoredSession | null, now: number): StoredSession {
  const stateChanged = !previous || previous.state !== hs.state
  return {
    sessionId: hs.sessionId,
    agentType: hs.agentType,
    kind: hs.kind,
    state: hs.state,
    stateChangedAt: stateChanged ? now : previous.stateChangedAt,
    projectId: hs.projectId ?? previous?.projectId ?? null,
    worktreeId: hs.worktreeId ?? previous?.worktreeId ?? null,
    worktreePath: hs.worktreePath ?? previous?.worktreePath ?? null,
    workspaceName: hs.workspaceName ?? previous?.workspaceName ?? null,
    branch: hs.branch ?? previous?.branch ?? null,
    title: hs.title ?? previous?.title ?? null,
    lastAssistantMessage: hs.lastAssistantMessage ?? previous?.lastAssistantMessage ?? null,
    paneKey: hs.terminal?.paneKey ?? previous?.paneKey ?? null,
    terminalHandle: hs.terminal?.handle ?? previous?.terminalHandle ?? null,
    incarnationId: hs.terminal?.incarnationId ?? previous?.incarnationId ?? null,
    live: hs.live,
    firstSeenAt: previous?.firstSeenAt ?? now,
    lastSeenAt: now,
    endedAt: hs.live ? null : (previous?.endedAt ?? (previous?.live ? now : null)),
    activityAt: hs.updatedAt,
    // The host reports it while the session runs; an ended session keeps the last one.
    resumeRef: hs.resumeRef ?? previous?.resumeRef ?? null,
  }
}

export interface SessionRegistryDeps {
  host: AgentHost
  store: Store
  clock: Clock
  logger: Logger
  /** Told what each refresh changed, once per refresh, whoever asked for it. */
  onChanges: (changes: SessionChanges) => void
}

/**
 * Mirrors the host's agent sessions into the store and reports what changed. Refreshes never
 * overlap: a listing is always saved over the state it was read after, so an older listing can
 * neither end a session a newer one saw nor bring back one it saw end.
 */
export class SessionRegistry {
  private readonly refreshes = new Coalescer(() => this.refreshOnce())
  /** Whether a refresh has gone through since Orcagram started. */
  private watching = false

  constructor(private readonly deps: SessionRegistryDeps) {}

  /**
   * Records one session the host just told us about (e.g. resolved from a caller). What a known
   * session is doing stays as the last refresh found it: the next one compares with that to tell
   * that a turn has ended, and would miss a turn recorded here.
   */
  remember(hs: HostSession): StoredSession {
    const { store, clock } = this.deps
    const previous = store.getSession(hs.sessionId)
    const next = storedFromHost(hs, previous, clock.now())
    const stored: StoredSession = previous
      ? {
          ...next,
          state: previous.state,
          stateChangedAt: previous.stateChangedAt,
          activityAt: previous.activityAt,
          lastAssistantMessage: previous.lastAssistantMessage,
        }
      : next
    store.saveSession(stored)
    return stored
  }

  /**
   * Reads the host's sessions into the store. Concurrent callers share one refresh; a call made
   * while one runs is served by the next, which starts after it.
   */
  refresh(): Promise<void> {
    return this.refreshes.run()
  }

  private async refreshOnce(): Promise<void> {
    const { host, store, clock, logger } = this.deps
    const changes: SessionChanges = {
      started: [],
      ended: [],
      stateChanged: [],
      turnEnded: [],
      spoke: [],
      baseline: [],
      changed: false,
    }
    let hostSessions: HostSession[]
    try {
      hostSessions = await host.listSessions()
    } catch (err) {
      logger.warn('host session refresh failed', { err })
      return
    }
    const now = clock.now()
    const seen = new Set<string>()
    for (const hs of hostSessions) {
      seen.add(hs.sessionId)
      const previous = store.getSession(hs.sessionId)
      const next = storedFromHost(hs, previous, now)
      if (!previous) {
        if (next.live) changes.started.push(next)
      } else {
        if (previous.live && !next.live) changes.ended.push(next)
        else if (!previous.live && next.live) changes.started.push(next)
        if (previous.state !== next.state) changes.stateChanged.push(next)
      }
      // Sessions stored by an older version have no activity yet: treat them as first seen.
      const known = (previous?.activityAt ?? null) !== null
      if (next.live && next.state === 'done') {
        if (!known) changes.baseline.push(next)
        else if (next.activityAt !== previous!.activityAt || previous!.state !== 'done')
          changes.turnEnded.push(next)
      } else if (next.live && next.state === 'working' && hs.lastAssistantMessage?.trim()) {
        if (!known || !this.watching) changes.baseline.push(next)
        else if (hs.lastAssistantMessage !== previous!.lastAssistantMessage) changes.spoke.push(next)
      }
      if (
        !previous ||
        previous.live !== next.live ||
        previous.state !== next.state ||
        previous.title !== next.title ||
        previous.branch !== next.branch ||
        previous.terminalHandle !== next.terminalHandle
      )
        changes.changed = true
      store.saveSession(next)
    }
    for (const stored of store.listSessions({ live: true })) {
      if (!seen.has(stored.sessionId)) {
        const ended = { ...stored, live: false, endedAt: now, lastSeenAt: now }
        store.saveSession(ended)
        changes.ended.push(ended)
        changes.changed = true
      }
    }
    this.watching = true
    this.deps.onChanges(changes)
  }

  live(projectId?: string): StoredSession[] {
    const filter = projectId === undefined ? { live: true } : { live: true, projectId }
    return this.deps.store
      .listSessions(filter)
      .filter((s) => s.kind === 'terminal' || s.kind === 'chat')
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.stateChangedAt - a.stateChangedAt)
  }

  recentlyEnded(projectId: string, sinceMs: number): StoredSession[] {
    const since = this.deps.clock.now() - sinceMs
    return this.deps.store
      .listSessions({ live: false, projectId })
      .filter((s) => (s.endedAt ?? s.lastSeenAt) >= since && s.kind === 'terminal')
      .sort((a, b) => (b.endedAt ?? b.lastSeenAt) - (a.endedAt ?? a.lastSeenAt))
  }
}
