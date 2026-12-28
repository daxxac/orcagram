import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  MemoryStore,
  type MessageBinding,
  type Store,
  type StoredAction,
  type StoredDelivery,
  type StoredNotification,
  type StoredProject,
  type StoredSession,
} from '@orcagram/core'
import { afterAll, describe, expect, it } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.js'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

function sqliteFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-db-'))
  dirs.push(dir)
  return path.join(dir, 'orcagram.db')
}

const project = (id: string, threadId: number | null): StoredProject => ({
  id,
  repoIds: [`r-${id}`],
  name: id,
  mode: 'topic',
  userMode: null,
  emoji: null,
  removed: false,
  hidden: false,
  paths: [`/work/${id}`],
  firstSeenAt: 1,
  lastSeenAt: 1,
  threadId,
  topicTitle: null,
  topicTitleLocked: false,
  topicCreatedBy: null,
})

const session = (sessionId: string, projectId: string, live: boolean): StoredSession => ({
  sessionId,
  agentType: 'claude',
  kind: 'terminal',
  state: 'done',
  stateChangedAt: 1,
  projectId,
  worktreeId: null,
  worktreePath: null,
  workspaceName: null,
  branch: 'main',
  title: null,
  lastAssistantMessage: null,
  paneKey: `${sessionId}:pane`,
  terminalHandle: `term_${sessionId}`,
  incarnationId: null,
  live,
  firstSeenAt: 1,
  lastSeenAt: 1,
  endedAt: null,
  activityAt: null,
  resumeRef: null,
})

const notification = (
  id: string,
  status: StoredNotification['status'],
  createdAt: number,
  dedupeHash: string | null,
): StoredNotification => ({
  id,
  type: 'question',
  title: null,
  body: 'body',
  priority: 'normal',
  projectId: 'p',
  sessionId: 's',
  agentType: 'claude',
  branch: null,
  threadId: 1,
  messageIds: [10],
  buttonMessageId: null,
  replyMode: 'terminal',
  dedupeHash,
  status,
  createdAt,
  expiresAt: null,
  answer: null,
  answeredAt: null,
  answerConsumedAt: null,
  answerConsumedVia: null,
})

const delivery = (
  id: string,
  status: StoredDelivery['status'],
  createdAt: number,
  sessionId: string | null,
): StoredDelivery => ({
  id,
  status,
  origin: 'reply',
  text: 'hi',
  files: [],
  threadId: 1,
  sourceMessageId: 5,
  replyToMessageId: null,
  notificationId: null,
  projectId: 'p',
  sessionId,
  agentType: 'claude',
  paneKey: null,
  terminalHandle: null,
  incarnationId: null,
  reason: null,
  attempts: 0,
  hostRequestId: null,
  stages: [],
  statusMessageId: null,
  answeredAt: null,
  createdAt,
  updatedAt: createdAt,
})

const action = (id: string, groupId: string, expiresAt: number): StoredAction => ({
  id,
  groupId,
  kind: 'route',
  label: id,
  payload: { n: 1 },
  createdAt: 0,
  expiresAt,
  usedAt: null,
  messageId: null,
})

const implementations: Array<[string, () => Store]> = [
  ['MemoryStore', () => new MemoryStore()],
  ['SqliteStore (file)', () => new SqliteStore(sqliteFile())],
  ['SqliteStore (memory)', () => new SqliteStore(':memory:')],
]

describe.each(implementations)('%s', (_name, make) => {
  it('stores projects and finds them by topic', () => {
    const s = make()
    s.saveProject(project('a', 11))
    s.saveProject(project('b', null))
    s.saveProject({ ...project('a', 12), name: 'renamed' })
    expect(s.getProject('a')).toMatchObject({ name: 'renamed', threadId: 12 })
    expect(s.getProjectByThread(12)?.id).toBe('a')
    expect(s.getProjectByThread(11)).toBeNull()
    expect(s.listProjects().map((p) => p.id)).toEqual(['a', 'b'])
    expect(s.getProject('missing')).toBeNull()
  })

  it('gives a project a new id in every record that names it', () => {
    const s = make()
    s.saveProject(project('old', 11))
    s.saveProject(project('other', 12))
    for (const [n, projectId] of [
      [1, 'old'],
      [2, 'other'],
    ] as const) {
      s.saveSession(session(`s${n}`, projectId, true))
      s.saveNotification({ ...notification(`n${n}`, 'open', n, null), projectId })
      s.saveDelivery({ ...delivery(`d${n}`, 'queued', n, null), projectId })
      s.saveAction({ ...action(`a${n}`, `g${n}`, 100), payload: { projectId, deliveryId: `d${n}` } })
      s.saveBinding({
        messageId: n,
        threadId: 1,
        kind: 'notification',
        projectId,
        sessionId: null,
        agentType: null,
        paneKey: null,
        terminalHandle: null,
        incarnationId: null,
        worktreeId: null,
        branch: null,
        notificationId: null,
        replyMode: 'none',
        createdAt: n,
      })
    }
    s.changeProjectId('old', 'new')
    expect(s.getProject('old')).toBeNull()
    expect(s.getProject('new')).toEqual({ ...project('old', 11), id: 'new' })
    expect(s.getProjectByThread(11)?.id).toBe('new')
    const idsOf = (n: number) => [
      s.getSession(`s${n}`)?.projectId,
      s.getNotification(`n${n}`)?.projectId,
      s.getDelivery(`d${n}`)?.projectId,
      s.getAction(`a${n}`)?.payload.projectId,
      s.getBinding(n)?.projectId,
    ]
    expect(idsOf(1)).toEqual(Array(5).fill('new'))
    expect(idsOf(2)).toEqual(Array(5).fill('other'))
    expect(s.listSessions({ projectId: 'new' }).map((x) => x.sessionId)).toEqual(['s1'])
    expect(s.listDeliveries({ projectId: 'new' }).map((d) => d.id)).toEqual(['d1'])
    expect(() => s.changeProjectId('new', 'other')).toThrow()
    expect(s.getProject('new')?.threadId).toBe(11)
    expect(s.getSession('s1')?.projectId).toBe('new')
  })

  it('filters sessions by liveness and project', () => {
    const s = make()
    s.saveSession(session('s1', 'p1', true))
    s.saveSession(session('s2', 'p1', false))
    s.saveSession(session('s3', 'p2', true))
    expect(s.listSessions({ live: true }).map((x) => x.sessionId)).toEqual(['s1', 's3'])
    expect(s.listSessions({ live: true, projectId: 'p1' }).map((x) => x.sessionId)).toEqual(['s1'])
    expect(s.listSessions({ projectId: 'p1' }).map((x) => x.sessionId)).toEqual(['s1', 's2'])
    expect(s.listSessions().length).toBe(3)
    s.saveSession({ ...session('s1', 'p1', false), endedAt: 9 })
    expect(s.getSession('s1')).toMatchObject({ live: false, endedAt: 9 })
  })

  it('keeps message bindings', () => {
    const s = make()
    const b: MessageBinding = {
      messageId: 77,
      threadId: 3,
      kind: 'question',
      projectId: 'p',
      sessionId: 's',
      agentType: 'codex',
      paneKey: 't:l',
      terminalHandle: 'term_1',
      incarnationId: 'i',
      worktreeId: 'w',
      branch: 'main',
      notificationId: 'n',
      replyMode: 'terminal',
      createdAt: 5,
    }
    s.saveBinding(b)
    expect(s.getBinding(77)).toEqual(b)
    expect(s.getBinding(78)).toBeNull()
  })

  it('finds notifications by dedupe hash and lists open questions oldest first', () => {
    const s = make()
    s.saveNotification(notification('n1', 'open', 100, 'h'))
    s.saveNotification(notification('n2', 'sent', 200, 'h'))
    s.saveNotification(notification('n3', 'open', 50, null))
    expect(s.findRecentByDedupe('h', 0)?.id).toBe('n2')
    expect(s.findRecentByDedupe('h', 201)).toBeNull()
    expect(s.listOpenQuestions().map((n) => n.id)).toEqual(['n3', 'n1'])
    s.saveNotification({
      ...notification('n1', 'answered', 100, 'h'),
      answer: { text: 'yes', source: 'button', at: '2026-12-20T10:00:00Z', files: [] },
    })
    expect(s.listOpenQuestions().map((n) => n.id)).toEqual(['n3'])
    expect(s.getNotification('n1')?.status).toBe('answered')
  })

  it('lists deliveries by status, session and project in creation order', () => {
    const s = make()
    s.saveDelivery(delivery('d2', 'queued', 20, 's1'))
    s.saveDelivery(delivery('d1', 'queued', 10, 's1'))
    s.saveDelivery(delivery('d3', 'delivered', 30, 's2'))
    expect(s.listDeliveries({ status: ['queued'] }).map((d) => d.id)).toEqual(['d1', 'd2'])
    expect(s.listDeliveries({ sessionId: 's2' }).map((d) => d.id)).toEqual(['d3'])
    expect(s.listDeliveries({ status: ['queued', 'delivered'], projectId: 'p' }).length).toBe(3)
    expect(s.listDeliveries({ status: [] })).toEqual([])
    s.saveDelivery({ ...delivery('d1', 'delivered', 10, 's1'), stages: ['input_accepted'] })
    expect(s.getDelivery('d1')).toMatchObject({ status: 'delivered', stages: ['input_accepted'] })
  })

  it('consumes a button group exactly once', () => {
    const s = make()
    s.saveAction(action('a1', 'g', 100))
    s.saveAction(action('a2', 'g', 100))
    s.saveAction(action('b1', 'h', 5))
    expect(s.consumeActionGroup('g', 42)).toBe(true)
    expect(s.consumeActionGroup('g', 43)).toBe(false)
    expect(s.getAction('a2')?.usedAt).toBe(42)
    expect(s.consumeActionGroup('nope', 1)).toBe(false)
    s.pruneActions(10)
    expect(s.getAction('b1')).toBeNull()
    expect(s.getAction('a1')).not.toBeNull()
  })

  it('processes each update once and keeps state values', () => {
    const s = make()
    expect(s.markUpdateProcessed(1, 10)).toBe(true)
    expect(s.markUpdateProcessed(1, 11)).toBe(false)
    s.pruneProcessedUpdates(20)
    expect(s.markUpdateProcessed(1, 30)).toBe(true)
    s.setState('offset', 99)
    s.setState('mutes', { '*': 5 })
    expect(s.getState<number>('offset')).toBe(99)
    expect(s.getState('mutes')).toEqual({ '*': 5 })
    s.setState('offset', null)
    expect(s.getState('offset')).toBeNull()
  })

  it('returns copies, not live references', () => {
    const s = make()
    const p = project('a', 1)
    s.saveProject(p)
    p.name = 'mutated'
    const read = s.getProject('a')!
    read.paths.push('/x')
    expect(s.getProject('a')).toMatchObject({ name: 'a', paths: ['/work/a'] })
  })

  it('prunes ended sessions by when they ended, or were last seen, and keeps live ones', () => {
    const s = make()
    s.saveSession({ ...session('ended-old', 'p', false), endedAt: 100, lastSeenAt: 900 })
    s.saveSession({ ...session('ended-new', 'p', false), endedAt: 600, lastSeenAt: 600 })
    s.saveSession({ ...session('gone-old', 'p', false), endedAt: null, lastSeenAt: 200 })
    s.saveSession({ ...session('live-old', 'p', true), lastSeenAt: 100 })
    expect(s.pruneSessions(500)).toBe(2)
    expect(
      s
        .listSessions()
        .map((x) => x.sessionId)
        .sort(),
    ).toEqual(['ended-new', 'live-old'])
    expect(s.pruneSessions(500)).toBe(0)
  })

  it('prunes old bindings except those of a question still open', () => {
    const s = make()
    const binding = (
      messageId: number,
      createdAt: number,
      notificationId: string | null,
    ): MessageBinding => ({
      messageId,
      threadId: 1,
      kind: 'notification',
      projectId: 'p',
      sessionId: 's',
      agentType: 'claude',
      paneKey: null,
      terminalHandle: null,
      incarnationId: null,
      worktreeId: null,
      branch: null,
      notificationId,
      replyMode: 'terminal',
      createdAt,
    })
    s.saveNotification(notification('open-q', 'open', 10, null))
    s.saveNotification(notification('done-q', 'answered', 10, null))
    s.saveBinding(binding(1, 10, 'open-q'))
    s.saveBinding(binding(2, 10, 'done-q'))
    s.saveBinding(binding(3, 10, null))
    s.saveBinding(binding(4, 900, null))
    expect(s.pruneBindings(500)).toBe(2)
    expect([1, 2, 3, 4].map((id) => s.getBinding(id) !== null)).toEqual([true, false, false, true])
  })

  it('prunes old notifications that are no longer open', () => {
    const s = make()
    s.saveNotification(notification('open-old', 'open', 10, null))
    s.saveNotification(notification('answered-old', 'answered', 10, null))
    s.saveNotification(notification('expired-old', 'expired', 10, null))
    s.saveNotification(notification('answered-new', 'answered', 900, null))
    expect(s.pruneNotifications(500)).toBe(2)
    expect(
      ['open-old', 'answered-old', 'expired-old', 'answered-new'].map((id) => s.getNotification(id) !== null),
    ).toEqual([true, false, false, true])
  })

  it('prunes deliveries in the given statuses by when they last changed', () => {
    const s = make()
    s.saveDelivery({ ...delivery('done-old', 'delivered', 10, 's'), updatedAt: 100 })
    s.saveDelivery({ ...delivery('done-touched', 'delivered', 10, 's'), updatedAt: 900 })
    s.saveDelivery({ ...delivery('queued-old', 'queued', 10, 's'), updatedAt: 100 })
    expect(s.pruneDeliveries(500, [])).toBe(0)
    expect(s.pruneDeliveries(500, ['delivered', 'failed'])).toBe(1)
    expect(['done-old', 'done-touched', 'queued-old'].map((id) => s.getDelivery(id) !== null)).toEqual([
      false,
      true,
      true,
    ])
  })

  it('lists state keys by literal prefix', () => {
    const s = make()
    s.setState('telegram.offset.1', 1)
    s.setState('telegram.offset.2', 2)
    s.setState('telegram_offsetX', 3)
    s.setState('other', 4)
    expect(s.listStateKeys('telegram.offset.').sort()).toEqual(['telegram.offset.1', 'telegram.offset.2'])
    expect(s.listStateKeys('telegram_')).toEqual(['telegram_offsetX'])
    expect(s.listStateKeys('%')).toEqual([])
  })

  it('keeps the newest audit entries first', () => {
    const s = make()
    s.audit({ at: 1, event: 'one', details: {} })
    s.audit({ at: 2, event: 'two', details: { k: 'v' } })
    expect(s.recentAudit(1)).toEqual([{ at: 2, event: 'two', details: { k: 'v' } }])
  })

  it('commits a transaction', () => {
    const s = make()
    const result = s.transaction(() => {
      s.saveProject(project('t', null))
      return 7
    })
    expect(result).toBe(7)
    expect(s.getProject('t')).not.toBeNull()
  })
})

describe('SqliteStore specifics', () => {
  it('rolls back a failed transaction, nested ones included', () => {
    const s = new SqliteStore(':memory:')
    expect(() =>
      s.transaction(() => {
        s.saveProject(project('x', null))
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(s.getProject('x')).toBeNull()

    s.transaction(() => {
      s.saveProject(project('outer', null))
      expect(() =>
        s.transaction(() => {
          s.saveProject(project('inner', null))
          throw new Error('inner')
        }),
      ).toThrow('inner')
    })
    expect(s.getProject('outer')).not.toBeNull()
    expect(s.getProject('inner')).toBeNull()
  })

  it('survives a reopen with data and schema intact, and keeps the file private', () => {
    const file = sqliteFile()
    const first = new SqliteStore(file)
    first.saveBinding({
      messageId: 5,
      threadId: 1,
      kind: 'notification',
      projectId: 'p',
      sessionId: 's',
      agentType: 'claude',
      paneKey: null,
      terminalHandle: null,
      incarnationId: null,
      worktreeId: null,
      branch: null,
      notificationId: null,
      replyMode: 'terminal',
      createdAt: 1,
    })
    first.close()
    const second = new SqliteStore(file)
    expect(second.getBinding(5)?.sessionId).toBe('s')
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    second.close()
  })

  it('fills the retention columns from the records of a schema 1 database', () => {
    const file = sqliteFile()
    const old = new SqliteStore(file)
    // Back to schema 1: the columns and indexes of migration 2 did not exist yet.
    old.db.exec(`
      DROP INDEX sessions_retired; DROP INDEX bindings_created; DROP INDEX deliveries_status_updated;
      ALTER TABLE sessions DROP COLUMN ended_at; ALTER TABLE sessions DROP COLUMN last_seen_at;
      ALTER TABLE bindings DROP COLUMN notification_id; ALTER TABLE deliveries DROP COLUMN updated_at;
      PRAGMA user_version = 1;
    `)
    const insert = (sql: string, ...values: (string | number)[]) => old.db.prepare(sql).run(...values)
    insert(
      'INSERT INTO sessions (session_id, project_id, live, data) VALUES (?, ?, 0, ?)',
      'ended',
      'p',
      JSON.stringify({ ...session('ended', 'p', false), endedAt: 100, lastSeenAt: 100 }),
    )
    insert(
      'INSERT INTO notifications (id, status, created_at, data) VALUES (?, ?, ?, ?)',
      'q',
      'open',
      10,
      JSON.stringify(notification('q', 'open', 10, null)),
    )
    insert(
      'INSERT INTO bindings (message_id, created_at, data) VALUES (?, ?, ?)',
      7,
      10,
      JSON.stringify({ messageId: 7, notificationId: 'q', createdAt: 10 }),
    )
    insert(
      'INSERT INTO deliveries (id, status, created_at, data) VALUES (?, ?, ?, ?)',
      'd',
      'delivered',
      10,
      JSON.stringify({ ...delivery('d', 'delivered', 10, 's'), updatedAt: 900 }),
    )
    old.close()

    const s = new SqliteStore(file)
    try {
      expect(
        Number((s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      ).toBe(3)
      expect(s.pruneSessions(500)).toBe(1)
      expect(s.pruneBindings(500)).toBe(0) // its question is still open
      expect(s.pruneDeliveries(500, ['delivered'])).toBe(0) // it changed at 900
      expect(s.pruneDeliveries(1000, ['delivered'])).toBe(1)
    } finally {
      s.close()
    }
  })

  it('fills in the repository of projects stored before it was kept', () => {
    const file = sqliteFile()
    const old = new SqliteStore(file)
    for (const id of ['repo:1234-abcd', 'github:acme/shop']) {
      const { repoIds: _, ...stored } = project(id, 7)
      old.db
        .prepare('INSERT INTO projects (id, thread_id, data) VALUES (?, 7, ?)')
        .run(id, JSON.stringify(stored))
    }
    old.db.exec('PRAGMA user_version = 2')
    old.close()
    const s = new SqliteStore(file)
    expect(s.getProject('repo:1234-abcd')).toEqual({
      ...project('repo:1234-abcd', 7),
      repoIds: ['1234-abcd'],
    })
    expect(s.getProject('github:acme/shop')?.repoIds).toEqual([])
    s.close()
  })

  it('refuses a database from a newer schema', () => {
    const file = sqliteFile()
    const s = new SqliteStore(file)
    s.db.exec('PRAGMA user_version = 99')
    s.close()
    expect(() => new SqliteStore(file)).toThrow(/newer Orcagram/)
  })
})

describe('SqliteStore transactions', () => {
  it('keeps working after a COMMIT fails', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-tx-'))
    const store = new SqliteStore(path.join(dir, 'orcagram.db'))
    try {
      // A deferred foreign key is checked at COMMIT: the commit fails and SQLite keeps the
      // transaction open.
      store.db.exec('PRAGMA foreign_keys = ON')
      store.db.exec(
        'CREATE TABLE parent (id INTEGER PRIMARY KEY); ' +
          'CREATE TABLE child (pid INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)',
      )
      expect(() => store.transaction(() => store.db.exec('INSERT INTO child VALUES (1)'))).toThrow(
        /FOREIGN KEY/,
      )
      expect(store.db.isTransaction).toBe(false)

      store.transaction(() => store.transaction(() => store.setState('after', 'ok')))
      expect(store.getState('after')).toBe('ok')
    } finally {
      store.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it('reports the original failure when rolling back fails as well', () => {
    const store = new SqliteStore(sqliteFile())
    try {
      let caught: unknown
      try {
        store.transaction(() =>
          store.transaction(() => {
            // The savepoint is gone, so ROLLBACK TO it fails after the original error.
            store.db.exec('RELEASE sp_1')
            throw new Error('original failure')
          }),
        )
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(AggregateError)
      const errors = (caught as AggregateError).errors as Error[]
      expect(errors[0]!.message).toBe('original failure')
      expect(errors[1]!.message).toMatch(/no such savepoint/)
      expect(store.db.isTransaction).toBe(false)
    } finally {
      store.close()
    }
  })
})
