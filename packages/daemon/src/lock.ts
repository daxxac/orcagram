import fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { OrcagramError } from '@orcagram/shared'
import { sqlite } from './sqlite.js'

/** SQLITE_BUSY: another connection holds the lock. */
const SQLITE_BUSY = 5
/** The first 16 bytes of every SQLite database file. */
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1')

/** Whether process `pid` exists (EPERM: it does, it belongs to someone else). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw err
  }
}

/** The pid of a lock file in the format of earlier releases: JSON with a numeric `pid`. */
function legacyLockPid(content: string): number | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
  const pid = (parsed as { pid?: unknown } | null)?.pid
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null
}

/**
 * Earlier releases kept the lock as a JSON file at the same path, which SQLite cannot open ("file
 * is not a database"). One left behind by a daemon that has exited is emptied in place: an empty
 * file is a valid empty database, and the file (whose inode the record locks belong to) stays the
 * same one. A live holder is an older daemon still running; anything else is not ours to touch.
 */
function clearLegacyLock(file: string): void {
  let fd: number
  try {
    fd = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  try {
    const header = Buffer.alloc(SQLITE_HEADER.length)
    const read = fs.readSync(fd, header, 0, header.length, 0)
    if (read === 0 || (read === header.length && header.equals(SQLITE_HEADER))) return
    const pid = legacyLockPid(fs.readFileSync(fd, 'utf8'))
    if (pid === null)
      throw new OrcagramError(
        'internal',
        `${file} is neither an Orcagram lock nor a SQLite database; move it away and start again`,
      )
    if (pid !== process.pid && isAlive(pid))
      throw new OrcagramError(
        'conflict',
        `Another Orcagram daemon (an earlier version) is already running (pid ${pid})`,
        { pid },
      )
    fs.ftruncateSync(fd, 0)
  } finally {
    fs.closeSync(fd)
  }
}

function holderPid(file: string): number | null {
  let content: string
  try {
    content = fs.readFileSync(`${file}.pid`, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  const pid = Number.parseInt(content, 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/**
 * One daemon per user, held as an exclusive SQLite lock (a POSIX record lock) on `file`.
 *
 * The operating system drops the lock when the holding process exits, however it exits, so a
 * crashed daemon never leaves a stale lock behind, and two daemons starting at the same moment
 * cannot both win. The lock file is never deleted: unlinking it while another process waits on it
 * would let a third process lock a fresh file at the same path. The holder's pid is written to
 * `<file>.pid` for messages only; it plays no part in the locking.
 */
export class InstanceLock {
  private constructor(
    private db: DatabaseSync | null,
    readonly file: string,
    readonly pid: number,
  ) {}

  static acquire(file: string): InstanceLock {
    clearLegacyLock(file)
    const db = new (sqlite().DatabaseSync)(file, { timeout: 0 })
    try {
      // In exclusive locking mode SQLite keeps every lock it takes until the connection closes.
      db.exec('PRAGMA locking_mode = EXCLUSIVE')
      db.exec('BEGIN EXCLUSIVE')
      db.exec('CREATE TABLE IF NOT EXISTS holder (pid INTEGER NOT NULL)')
      db.exec('DELETE FROM holder')
      db.prepare('INSERT INTO holder (pid) VALUES (?)').run(process.pid)
      db.exec('COMMIT')
    } catch (err) {
      db.close()
      if ((err as { errcode?: number }).errcode === SQLITE_BUSY) {
        const pid = holderPid(file)
        throw new OrcagramError(
          'conflict',
          `Another Orcagram daemon is already running${pid ? ` (pid ${pid})` : ''}`,
          { pid },
        )
      }
      throw err
    }
    try {
      fs.chmodSync(file, 0o600)
      fs.writeFileSync(`${file}.pid`, String(process.pid), { mode: 0o600 })
    } catch (err) {
      db.close() // a lock nobody will release would block every later start
      throw err
    }
    return new InstanceLock(db, file, process.pid)
  }

  release(): void {
    if (!this.db) return
    if (holderPid(this.file) === this.pid) fs.rmSync(`${this.file}.pid`, { force: true })
    this.db.close() // drops the lock
    this.db = null
  }
}
