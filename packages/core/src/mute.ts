import type { Store } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'

const ALL = '*'

/** Silences notification sound per project (or everywhere) until a moment in time. */
export class MuteService {
  constructor(private readonly deps: { store: Store; clock: Clock }) {}

  private scopes(): Record<string, number> {
    return this.deps.store.getState<Record<string, number>>('mutes') ?? {}
  }

  mute(projectId: string | null, until: number): void {
    const scopes = this.scopes()
    scopes[projectId ?? ALL] = until
    this.deps.store.setState('mutes', scopes)
  }

  /** Unmutes one project, or — with `null` — everything. */
  unmute(projectId: string | null): void {
    if (projectId === null) {
      this.deps.store.setState('mutes', null)
      return
    }
    const scopes = this.scopes()
    delete scopes[projectId]
    this.deps.store.setState('mutes', scopes)
  }

  mutedUntil(projectId: string | null): number | null {
    const now = this.deps.clock.now()
    const scopes = this.scopes()
    const candidates = [scopes[ALL], projectId ? scopes[projectId] : undefined].filter(
      (t): t is number => typeof t === 'number' && t > now,
    )
    return candidates.length ? Math.max(...candidates) : null
  }

  isMuted(projectId: string | null): boolean {
    return this.mutedUntil(projectId) !== null
  }
}
