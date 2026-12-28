import type {
  AuditEntry,
  DeliveryStatus,
  MessageBinding,
  Store,
  StoredAction,
  StoredDelivery,
  StoredNotification,
  StoredProject,
  StoredSession,
} from './ports/store.js'

const copy = <T>(value: T): T => structuredClone(value)

/** Store kept in memory: tests and the demo mode. Values are copied in and out like a database. */
export class MemoryStore implements Store {
  private readonly projects = new Map<string, StoredProject>()
  private readonly sessions = new Map<string, StoredSession>()
  private readonly bindings = new Map<number, MessageBinding>()
  private readonly notifications = new Map<string, StoredNotification>()
  private readonly deliveries = new Map<string, StoredDelivery>()
  private readonly actions = new Map<string, StoredAction>()
  private readonly updates = new Map<number, number>()
  private readonly state = new Map<string, unknown>()
  private readonly auditLog: AuditEntry[] = []

  getProject(id: string): StoredProject | null {
    const p = this.projects.get(id)
    return p ? copy(p) : null
  }

  getProjectByThread(threadId: number): StoredProject | null {
    for (const p of this.projects.values()) if (p.threadId === threadId) return copy(p)
    return null
  }

  listProjects(): StoredProject[] {
    return [...this.projects.values()].map(copy)
  }

  saveProject(project: StoredProject): void {
    this.projects.set(project.id, copy(project))
  }

  changeProjectId(from: string, to: string): void {
    if (this.projects.has(to)) throw new Error(`Project ${to} exists already`)
    const project = this.projects.get(from)
    if (project) {
      this.projects.delete(from)
      this.projects.set(to, { ...project, id: to })
    }
    const records = [this.sessions, this.bindings, this.notifications, this.deliveries]
    for (const table of records)
      for (const record of table.values()) if (record.projectId === from) record.projectId = to
    for (const { payload } of this.actions.values()) if (payload.projectId === from) payload.projectId = to
  }

  getSession(sessionId: string): StoredSession | null {
    const s = this.sessions.get(sessionId)
    return s ? copy(s) : null
  }

  listSessions(filter: { live?: boolean; projectId?: string } = {}): StoredSession[] {
    return [...this.sessions.values()]
      .filter(
        (s) =>
          (filter.live === undefined || s.live === filter.live) &&
          (filter.projectId === undefined || s.projectId === filter.projectId),
      )
      .map(copy)
  }

  saveSession(session: StoredSession): void {
    this.sessions.set(session.sessionId, copy(session))
  }

  pruneSessions(before: number): number {
    let deleted = 0
    for (const [id, s] of this.sessions) {
      if (!s.live && (s.endedAt ?? s.lastSeenAt) < before) {
        this.sessions.delete(id)
        deleted++
      }
    }
    return deleted
  }

  saveBinding(binding: MessageBinding): void {
    this.bindings.set(binding.messageId, copy(binding))
  }

  getBinding(messageId: number): MessageBinding | null {
    const b = this.bindings.get(messageId)
    return b ? copy(b) : null
  }

  pruneBindings(before: number): number {
    let deleted = 0
    for (const [id, b] of this.bindings) {
      const open = b.notificationId !== null && this.notifications.get(b.notificationId)?.status === 'open'
      if (b.createdAt < before && !open) {
        this.bindings.delete(id)
        deleted++
      }
    }
    return deleted
  }

  saveNotification(notification: StoredNotification): void {
    this.notifications.set(notification.id, copy(notification))
  }

  getNotification(id: string): StoredNotification | null {
    const n = this.notifications.get(id)
    return n ? copy(n) : null
  }

  findRecentByDedupe(dedupeHash: string, since: number): StoredNotification | null {
    let best: StoredNotification | null = null
    for (const n of this.notifications.values()) {
      if (n.dedupeHash === dedupeHash && n.createdAt >= since && (!best || n.createdAt > best.createdAt))
        best = n
    }
    return best ? copy(best) : null
  }

  listOpenQuestions(): StoredNotification[] {
    return [...this.notifications.values()]
      .filter((n) => n.status === 'open')
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(copy)
  }

  pruneNotifications(before: number): number {
    let deleted = 0
    for (const [id, n] of this.notifications) {
      if (n.status !== 'open' && n.createdAt < before) {
        this.notifications.delete(id)
        deleted++
      }
    }
    return deleted
  }

  saveDelivery(delivery: StoredDelivery): void {
    this.deliveries.set(delivery.id, copy(delivery))
  }

  getDelivery(id: string): StoredDelivery | null {
    const d = this.deliveries.get(id)
    return d ? copy(d) : null
  }

  listDeliveries(filter: {
    status?: DeliveryStatus[]
    sessionId?: string
    projectId?: string
    since?: number
  }): StoredDelivery[] {
    return [...this.deliveries.values()]
      .filter(
        (d) =>
          (!filter.status || filter.status.includes(d.status)) &&
          (filter.sessionId === undefined || d.sessionId === filter.sessionId) &&
          (filter.projectId === undefined || d.projectId === filter.projectId) &&
          (filter.since === undefined || d.createdAt >= filter.since),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(copy)
  }

  pruneDeliveries(before: number, statuses: readonly DeliveryStatus[]): number {
    let deleted = 0
    for (const [id, d] of this.deliveries) {
      if (statuses.includes(d.status) && d.updatedAt < before) {
        this.deliveries.delete(id)
        deleted++
      }
    }
    return deleted
  }

  saveAction(action: StoredAction): void {
    this.actions.set(action.id, copy(action))
  }

  getAction(id: string): StoredAction | null {
    const a = this.actions.get(id)
    return a ? copy(a) : null
  }

  consumeActionGroup(groupId: string, at: number): boolean {
    const group = [...this.actions.values()].filter((a) => a.groupId === groupId)
    if (group.length === 0 || group.some((a) => a.usedAt !== null)) return false
    for (const a of group) a.usedAt = at
    return true
  }

  pruneActions(before: number): void {
    for (const [id, a] of this.actions) if (a.expiresAt < before) this.actions.delete(id)
  }

  markUpdateProcessed(updateId: number, at: number): boolean {
    if (this.updates.has(updateId)) return false
    this.updates.set(updateId, at)
    return true
  }

  pruneProcessedUpdates(before: number): void {
    for (const [id, at] of this.updates) if (at < before) this.updates.delete(id)
  }

  getState<T>(key: string): T | null {
    return this.state.has(key) ? copy(this.state.get(key) as T) : null
  }

  setState<T>(key: string, value: T | null): void {
    if (value === null) this.state.delete(key)
    else this.state.set(key, copy(value))
  }

  listStateKeys(prefix: string): string[] {
    return [...this.state.keys()].filter((key) => key.startsWith(prefix))
  }

  audit(entry: AuditEntry): void {
    this.auditLog.push(copy(entry))
    if (this.auditLog.length > 1000) this.auditLog.splice(0, this.auditLog.length - 1000)
  }

  recentAudit(limit: number): AuditEntry[] {
    return this.auditLog.slice(-limit).reverse().map(copy)
  }

  transaction<T>(fn: () => T): T {
    return fn()
  }
}
