import { expect, it } from 'vitest'
import type {
  MessageBinding,
  Store,
  StoredDelivery,
  StoredNotification,
  StoredSession,
} from '../src/ports/store.js'

/**
 * What every Store must do to prune old history. Shared by the store implementations' tests
 * (MemoryStore here; the daemon's SqliteStore can run the same function).
 */
export function storeRetentionContract(make: () => Store): void {
  const session = (
    sessionId: string,
    live: boolean,
    endedAt: number | null,
    lastSeenAt = 0,
  ): StoredSession => ({
    sessionId,
    agentType: 'claude',
    kind: 'terminal',
    state: 'done',
    stateChangedAt: 0,
    projectId: 'p',
    worktreeId: null,
    worktreePath: null,
    workspaceName: null,
    branch: null,
    title: null,
    lastAssistantMessage: null,
    paneKey: null,
    terminalHandle: null,
    incarnationId: null,
    live,
    firstSeenAt: 0,
    lastSeenAt,
    endedAt,
    activityAt: null,
    resumeRef: null,
  })
  const notification = (
    id: string,
    status: StoredNotification['status'],
    createdAt: number,
  ): StoredNotification => ({
    id,
    type: 'question',
    title: null,
    body: id,
    priority: 'normal',
    projectId: 'p',
    sessionId: null,
    agentType: null,
    branch: null,
    threadId: null,
    messageIds: [],
    buttonMessageId: null,
    replyMode: 'return',
    dedupeHash: null,
    warnings: [],
    status,
    createdAt,
    expiresAt: null,
    answer: null,
    answeredAt: null,
    answerConsumedAt: null,
    answerConsumedVia: null,
  })
  const binding = (messageId: number, notificationId: string | null, createdAt: number): MessageBinding => ({
    messageId,
    threadId: null,
    kind: notificationId ? 'question' : 'user_message',
    projectId: 'p',
    sessionId: null,
    agentType: null,
    paneKey: null,
    terminalHandle: null,
    incarnationId: null,
    worktreeId: null,
    branch: null,
    notificationId,
    replyMode: 'terminal',
    createdAt,
  })
  const delivery = (id: string, status: StoredDelivery['status'], updatedAt: number): StoredDelivery => ({
    id,
    status,
    origin: 'message',
    text: id,
    files: [],
    threadId: null,
    sourceMessageId: null,
    replyToMessageId: null,
    notificationId: null,
    projectId: 'p',
    sessionId: null,
    agentType: null,
    paneKey: null,
    terminalHandle: null,
    incarnationId: null,
    reason: null,
    attempts: 0,
    hostRequestId: null,
    stages: [],
    statusMessageId: null,
    answeredAt: null,
    createdAt: 0,
    updatedAt,
  })

  it('prunes deliveries of the given statuses last updated before the cutoff', () => {
    const s = make()
    s.saveDelivery(delivery('old-done', 'delivered', 10))
    s.saveDelivery(delivery('old-queued', 'queued', 10))
    s.saveDelivery(delivery('new-done', 'delivered', 100))
    s.saveDelivery(delivery('old-cancelled', 'cancelled', 10))
    expect(s.pruneDeliveries(50, ['delivered', 'cancelled'])).toBe(2)
    expect(s.getDelivery('old-done')).toBeNull()
    expect(s.getDelivery('old-cancelled')).toBeNull()
    expect(s.getDelivery('old-queued')?.status).toBe('queued')
    expect(s.getDelivery('new-done')?.status).toBe('delivered')
  })

  it('prunes old notifications that are not open, and bindings unless their question is open', () => {
    const s = make()
    s.saveNotification(notification('old-answered', 'answered', 10))
    s.saveNotification(notification('old-open', 'open', 10))
    s.saveNotification(notification('new-sent', 'sent', 100))
    s.saveBinding(binding(1, 'old-answered', 10))
    s.saveBinding(binding(2, 'old-open', 10))
    s.saveBinding(binding(3, null, 10))
    s.saveBinding(binding(4, null, 100))
    expect(s.pruneNotifications(50)).toBe(1)
    expect(s.getNotification('old-answered')).toBeNull()
    expect(s.getNotification('old-open')?.status).toBe('open')
    expect(s.getNotification('new-sent')?.status).toBe('sent')
    expect(s.pruneBindings(50)).toBe(2)
    expect([1, 2, 3, 4].map((id) => s.getBinding(id) !== null)).toEqual([false, true, false, true])
  })

  it('prunes sessions that ended before the cutoff, never live ones', () => {
    const s = make()
    s.saveSession(session('old-ended', false, 10))
    s.saveSession(session('new-ended', false, 100))
    s.saveSession(session('never-ended', false, null, 10))
    s.saveSession(session('live', true, null, 10))
    expect(s.pruneSessions(50)).toBe(2)
    expect(
      s
        .listSessions()
        .map((x) => x.sessionId)
        .sort(),
    ).toEqual(['live', 'new-ended'])
  })

  it('lists state keys by prefix', () => {
    const s = make()
    s.setState('relay:last:a', 'x')
    s.setState('relay:last:b', 'y')
    s.setState('relay:other', 'z')
    expect(s.listStateKeys('relay:last:').sort()).toEqual(['relay:last:a', 'relay:last:b'])
    s.setState('relay:last:a', null)
    expect(s.listStateKeys('relay:last:')).toEqual(['relay:last:b'])
  })
}
