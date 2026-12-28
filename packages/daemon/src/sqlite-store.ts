import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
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
} from '@orcagram/core'
import { sqlite } from './sqlite.js'

/**
 * Each record is stored whole as JSON next to the columns the store queries by. Migrations run in
 * order inside a transaction and bump `PRAGMA user_version`.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    thread_id INTEGER,
    data TEXT NOT NULL
  );
  CREATE INDEX projects_thread ON projects(thread_id);

  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    project_id TEXT,
    live INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX sessions_live_project ON sessions(live, project_id);

  CREATE TABLE bindings (
    message_id INTEGER PRIMARY KEY,
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL
  );

  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    dedupe_hash TEXT,
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX notifications_status ON notifications(status, created_at);
  CREATE INDEX notifications_dedupe ON notifications(dedupe_hash, created_at);

  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    session_id TEXT,
    project_id TEXT,
    created_at INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX deliveries_status ON deliveries(status, created_at);
  CREATE INDEX deliveries_session ON deliveries(session_id, created_at);

  CREATE TABLE actions (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    data TEXT NOT NULL
  );
  CREATE INDEX actions_group ON actions(group_id);
  CREATE INDEX actions_expiry ON actions(expires_at);

  CREATE TABLE processed_updates (
    update_id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL
  );
  CREATE INDEX processed_updates_at ON processed_updates(at);

  CREATE TABLE state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    event TEXT NOT NULL,
    details TEXT NOT NULL
  );
  `,
  // 2: columns for retention pruning, filled from the stored records.
  `
  ALTER TABLE sessions ADD COLUMN ended_at INTEGER;
  ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
  UPDATE sessions SET ended_at = json_extract(data, '$.endedAt'),
    last_seen_at = coalesce(json_extract(data, '$.lastSeenAt'), 0);
  CREATE INDEX sessions_retired ON sessions(live, coalesce(ended_at, last_seen_at));

  ALTER TABLE bindings ADD COLUMN notification_id TEXT;
  UPDATE bindings SET notification_id = json_extract(data, '$.notificationId');
  CREATE INDEX bindings_created ON bindings(created_at);

  ALTER TABLE deliveries ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
  UPDATE deliveries SET updated_at = coalesce(json_extract(data, '$.updatedAt'), created_at);
  CREATE INDEX deliveries_status_updated ON deliveries(status, updated_at);
  `,
  // 3: a project's repositories. Orca's id of a project without a remote names its only one; for
  // the others the next sync fills them in.
  `
  UPDATE projects SET data = json_set(data, '$.repoIds',
    CASE WHEN id LIKE 'repo:%' THEN json_array(substr(id, 6)) ELSE json_array() END);
  `,
]

const AUDIT_KEEP = 5000

type Row = Record<string, SQLInputValue>

function parse<T>(row: Record<string, unknown> | undefined, column = 'data'): T | null {
  return row ? (JSON.parse(String(row[column])) as T) : null
}

/** A stored session; rows written before `resumeRef` existed have none. */
function parseSession(row: Record<string, unknown> | undefined): StoredSession | null {
  const s = parse<Omit<StoredSession, 'resumeRef'> & { resumeRef?: string | null }>(row)
  return s ? { ...s, resumeRef: s.resumeRef ?? null } : null
}

export class SqliteStore implements Store {
  readonly db: DatabaseSync
  private depth = 0

  constructor(file: string) {
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'a', 0o600))
      fs.chmodSync(file, 0o600)
    }
    this.db = new (sqlite().DatabaseSync)(file)
    this.db.exec('PRAGMA busy_timeout = 5000')
    if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.migrate()
  }

  private migrate(): void {
    const current = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version)
    if (current > MIGRATIONS.length)
      throw new Error(
        `The database was written by a newer Orcagram (schema ${current}); this build knows ${MIGRATIONS.length}.`,
      )
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[v]!)
        this.db.exec(`PRAGMA user_version = ${v + 1}`)
      })
    }
  }

  close(): void {
    this.db.close()
  }

  private one(sql: string, ...params: SQLInputValue[]): Record<string, unknown> | undefined {
    return this.db.prepare(sql).get(...params) as Record<string, unknown> | undefined
  }

  private all(sql: string, ...params: SQLInputValue[]): Record<string, unknown>[] {
    return this.db.prepare(sql).all(...params) as Record<string, unknown>[]
  }

  private run(sql: string, ...params: SQLInputValue[]): { changes: number } {
    const r = this.db.prepare(sql).run(...params)
    return { changes: Number(r.changes) }
  }

  // projects ---------------------------------------------------------------------------------

  getProject(id: string): StoredProject | null {
    return parse(this.one('SELECT data FROM projects WHERE id = ?', id))
  }

  getProjectByThread(threadId: number): StoredProject | null {
    return parse(this.one('SELECT data FROM projects WHERE thread_id = ? LIMIT 1', threadId))
  }

  listProjects(): StoredProject[] {
    return this.all('SELECT data FROM projects ORDER BY rowid').map((r) => parse<StoredProject>(r)!)
  }

  saveProject(project: StoredProject): void {
    this.run(
      `INSERT INTO projects (id, thread_id, data) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET thread_id = excluded.thread_id, data = excluded.data`,
      project.id,
      project.threadId,
      JSON.stringify(project),
    )
  }

  changeProjectId(from: string, to: string): void {
    this.transaction(() => {
      this.run("UPDATE projects SET id = ?, data = json_set(data, '$.id', ?) WHERE id = ?", to, to, from)
      for (const table of ['sessions', 'deliveries'])
        this.run(
          `UPDATE ${table} SET project_id = ?, data = json_set(data, '$.projectId', ?) WHERE project_id = ?`,
          to,
          to,
          from,
        )
      for (const [table, field] of [
        ['bindings', '$.projectId'],
        ['notifications', '$.projectId'],
        ['actions', '$.payload.projectId'],
      ] as const)
        this.run(
          `UPDATE ${table} SET data = json_set(data, '${field}', ?) WHERE json_extract(data, '${field}') = ?`,
          to,
          from,
        )
    })
  }

  // sessions ---------------------------------------------------------------------------------

  getSession(sessionId: string): StoredSession | null {
    return parseSession(this.one('SELECT data FROM sessions WHERE session_id = ?', sessionId))
  }

  listSessions(filter: { live?: boolean; projectId?: string } = {}): StoredSession[] {
    const where: string[] = []
    const params: SQLInputValue[] = []
    if (filter.live !== undefined) {
      where.push('live = ?')
      params.push(filter.live ? 1 : 0)
    }
    if (filter.projectId !== undefined) {
      where.push('project_id = ?')
      params.push(filter.projectId)
    }
    const sql = `SELECT data FROM sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid`
    return this.all(sql, ...params).map((r) => parseSession(r)!)
  }

  saveSession(session: StoredSession): void {
    this.run(
      `INSERT INTO sessions (session_id, project_id, live, ended_at, last_seen_at, data) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET project_id = excluded.project_id, live = excluded.live,
         ended_at = excluded.ended_at, last_seen_at = excluded.last_seen_at, data = excluded.data`,
      session.sessionId,
      session.projectId,
      session.live ? 1 : 0,
      session.endedAt,
      session.lastSeenAt,
      JSON.stringify(session),
    )
  }

  pruneSessions(before: number): number {
    return this.run('DELETE FROM sessions WHERE live = 0 AND coalesce(ended_at, last_seen_at) < ?', before)
      .changes
  }

  // bindings ---------------------------------------------------------------------------------

  saveBinding(binding: MessageBinding): void {
    this.run(
      `INSERT INTO bindings (message_id, created_at, notification_id, data) VALUES (?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET created_at = excluded.created_at,
         notification_id = excluded.notification_id, data = excluded.data`,
      binding.messageId,
      binding.createdAt,
      binding.notificationId,
      JSON.stringify(binding),
    )
  }

  getBinding(messageId: number): MessageBinding | null {
    return parse(this.one('SELECT data FROM bindings WHERE message_id = ?', messageId))
  }

  pruneBindings(before: number): number {
    return this.run(
      `DELETE FROM bindings WHERE created_at < ? AND NOT EXISTS (
         SELECT 1 FROM notifications n WHERE n.id = bindings.notification_id AND n.status = 'open')`,
      before,
    ).changes
  }

  // notifications ----------------------------------------------------------------------------

  saveNotification(n: StoredNotification): void {
    this.run(
      `INSERT INTO notifications (id, status, dedupe_hash, created_at, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, dedupe_hash = excluded.dedupe_hash,
         created_at = excluded.created_at, data = excluded.data`,
      n.id,
      n.status,
      n.dedupeHash,
      n.createdAt,
      JSON.stringify(n),
    )
  }

  getNotification(id: string): StoredNotification | null {
    return parse(this.one('SELECT data FROM notifications WHERE id = ?', id))
  }

  findRecentByDedupe(dedupeHash: string, since: number): StoredNotification | null {
    return parse(
      this.one(
        'SELECT data FROM notifications WHERE dedupe_hash = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1',
        dedupeHash,
        since,
      ),
    )
  }

  listOpenQuestions(): StoredNotification[] {
    return this.all("SELECT data FROM notifications WHERE status = 'open' ORDER BY created_at").map(
      (r) => parse<StoredNotification>(r)!,
    )
  }

  pruneNotifications(before: number): number {
    return this.run("DELETE FROM notifications WHERE status <> 'open' AND created_at < ?", before).changes
  }

  // deliveries -------------------------------------------------------------------------------

  saveDelivery(d: StoredDelivery): void {
    this.run(
      `INSERT INTO deliveries (id, status, session_id, project_id, created_at, updated_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, session_id = excluded.session_id,
         project_id = excluded.project_id, created_at = excluded.created_at,
         updated_at = excluded.updated_at, data = excluded.data`,
      d.id,
      d.status,
      d.sessionId,
      d.projectId,
      d.createdAt,
      d.updatedAt,
      JSON.stringify(d),
    )
  }

  pruneDeliveries(before: number, statuses: readonly DeliveryStatus[]): number {
    if (statuses.length === 0) return 0
    return this.run(
      `DELETE FROM deliveries WHERE updated_at < ? AND status IN (${statuses.map(() => '?').join(', ')})`,
      before,
      ...statuses,
    ).changes
  }

  getDelivery(id: string): StoredDelivery | null {
    return parse(this.one('SELECT data FROM deliveries WHERE id = ?', id))
  }

  listDeliveries(filter: {
    status?: DeliveryStatus[]
    sessionId?: string
    projectId?: string
    since?: number
  }): StoredDelivery[] {
    const where: string[] = []
    const params: SQLInputValue[] = []
    if (filter.status) {
      if (filter.status.length === 0) return []
      where.push(`status IN (${filter.status.map(() => '?').join(', ')})`)
      params.push(...filter.status)
    }
    if (filter.sessionId !== undefined) {
      where.push('session_id = ?')
      params.push(filter.sessionId)
    }
    if (filter.projectId !== undefined) {
      where.push('project_id = ?')
      params.push(filter.projectId)
    }
    if (filter.since !== undefined) {
      where.push('created_at >= ?')
      params.push(filter.since)
    }
    const sql = `SELECT data FROM deliveries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, rowid`
    return this.all(sql, ...params).map((r) => parse<StoredDelivery>(r)!)
  }

  // actions ----------------------------------------------------------------------------------

  saveAction(a: StoredAction): void {
    this.run(
      `INSERT INTO actions (id, group_id, expires_at, used_at, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET group_id = excluded.group_id, expires_at = excluded.expires_at,
         used_at = excluded.used_at, data = excluded.data`,
      a.id,
      a.groupId,
      a.expiresAt,
      a.usedAt,
      JSON.stringify(a),
    )
  }

  getAction(id: string): StoredAction | null {
    return parse(this.one('SELECT data FROM actions WHERE id = ?', id))
  }

  consumeActionGroup(groupId: string, at: number): boolean {
    return this.transaction(() => {
      const row = this.one(
        'SELECT COUNT(*) AS total, COUNT(used_at) AS used FROM actions WHERE group_id = ?',
        groupId,
      )
      if (!row || Number(row.total) === 0 || Number(row.used) > 0) return false
      this.run(
        "UPDATE actions SET used_at = ?, data = json_set(data, '$.usedAt', ?) WHERE group_id = ?",
        at,
        at,
        groupId,
      )
      return true
    })
  }

  pruneActions(before: number): void {
    this.run('DELETE FROM actions WHERE expires_at < ?', before)
  }

  // updates & state --------------------------------------------------------------------------

  markUpdateProcessed(updateId: number, at: number): boolean {
    return (
      this.run('INSERT OR IGNORE INTO processed_updates (update_id, at) VALUES (?, ?)', updateId, at)
        .changes > 0
    )
  }

  pruneProcessedUpdates(before: number): void {
    this.run('DELETE FROM processed_updates WHERE at < ?', before)
  }

  getState<T>(key: string): T | null {
    return parse<T>(this.one('SELECT value FROM state WHERE key = ?', key), 'value')
  }

  listStateKeys(prefix: string): string[] {
    // substr, not LIKE: `_` and `%` in a prefix are ordinary characters.
    return this.all(
      'SELECT key FROM state WHERE substr(key, 1, ?) = ? ORDER BY key',
      prefix.length,
      prefix,
    ).map((r) => String(r.key))
  }

  setState<T>(key: string, value: T | null): void {
    if (value === null) this.run('DELETE FROM state WHERE key = ?', key)
    else
      this.run(
        'INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        key,
        JSON.stringify(value),
      )
  }

  // audit ------------------------------------------------------------------------------------

  audit(entry: AuditEntry): void {
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO audit (at, event, details) VALUES (?, ?, ?)')
      .run(entry.at, entry.event, JSON.stringify(entry.details))
    const id = Number(lastInsertRowid)
    if (id % 100 === 0) this.run('DELETE FROM audit WHERE id <= ?', id - AUDIT_KEEP)
  }

  recentAudit(limit: number): AuditEntry[] {
    return this.all('SELECT at, event, details FROM audit ORDER BY id DESC LIMIT ?', limit).map((r) => ({
      at: Number(r.at),
      event: String(r.event),
      details: JSON.parse(String(r.details)) as Record<string, unknown>,
    }))
  }

  // transactions -----------------------------------------------------------------------------

  /**
   * Runs `fn` in a transaction (a savepoint when nested). The depth counter is restored on every
   * path, and a COMMIT that fails is rolled back, so one failed write never poisons the store.
   */
  transaction<T>(fn: () => T): T {
    const outer = this.depth === 0
    const savepoint = `sp_${this.depth}`
    this.db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`)
    this.depth++
    let result: T
    try {
      result = fn()
    } catch (err) {
      this.depth--
      this.undoAfter(err, outer, savepoint)
      throw err
    }
    this.depth--
    try {
      this.db.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`)
    } catch (err) {
      // SQLite may keep the transaction open after a failed COMMIT (e.g. SQLITE_BUSY).
      this.undoAfter(err, outer, savepoint)
      throw err
    }
    return result
  }

  /** Rolls back after `failure`; if that fails too, both errors are reported, the original first. */
  private undoAfter(failure: unknown, outer: boolean, savepoint: string): void {
    try {
      this.undo(outer, savepoint)
    } catch (undoErr) {
      throw new AggregateError([failure, undoErr], 'A transaction failed and could not be rolled back')
    }
  }

  private undo(outer: boolean, savepoint: string): void {
    if (!outer) this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`)
    else if (this.db.isTransaction) this.db.exec('ROLLBACK')
  }
}
