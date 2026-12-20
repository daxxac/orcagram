import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isOrcagramError } from '@orcagram/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InstanceLock } from '../src/lock.js'

/** Another process taking the same kind of SQLite lock on `file`, then idling. */
const HOLDER = `
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.argv[1], { timeout: 0 })
db.exec('PRAGMA locking_mode = EXCLUSIVE')
db.exec('BEGIN EXCLUSIVE')
db.exec('CREATE TABLE IF NOT EXISTS t (x)')
db.exec('COMMIT')
process.stdout.write('held')
setInterval(() => {}, 1000)
`

let dir: string
let file: string
let child: ChildProcess | null = null

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-lock-'))
  file = path.join(dir, 'instance.lock')
})

afterEach(() => {
  child?.kill('SIGKILL')
  child = null
  fs.rmSync(dir, { recursive: true, force: true })
})

function conflict(fn: () => unknown): unknown {
  try {
    fn()
    return null
  } catch (err) {
    return err
  }
}

describe('InstanceLock', () => {
  it('admits one holder and frees the lock on release', () => {
    const lock = InstanceLock.acquire(file)
    const err = conflict(() => InstanceLock.acquire(file))
    expect(isOrcagramError(err, 'conflict')).toBe(true)
    expect((err as Error).message).toContain(`pid ${process.pid}`)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    lock.release()
    InstanceLock.acquire(file).release()
  })

  it('refuses while another process holds it and recovers when that process is killed', async () => {
    child = spawn(process.execPath, ['-e', HOLDER, file], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise<void>((resolve) => child!.stdout!.once('data', () => resolve()))
    expect(
      isOrcagramError(
        conflict(() => InstanceLock.acquire(file)),
        'conflict',
      ),
    ).toBe(true)

    child.kill('SIGKILL') // no clean-up runs: the operating system drops the lock
    await new Promise((resolve) => child!.once('exit', resolve))
    child = null
    InstanceLock.acquire(file).release()
  })
})

describe('InstanceLock over a lock file of an earlier release', () => {
  it('replaces a JSON lock left behind by a daemon that has exited', async () => {
    const dead = spawn(process.execPath, ['-e', ''])
    const pid = await new Promise<number>((resolve) => dead.once('exit', () => resolve(dead.pid!)))
    fs.writeFileSync(file, JSON.stringify({ pid, startedAt: '2026-01-01T00:00:00Z' }))
    const lock = InstanceLock.acquire(file)
    expect(fs.readFileSync(file).subarray(0, 16).toString('latin1')).toBe('SQLite format 3\0')
    expect(
      isOrcagramError(
        conflict(() => InstanceLock.acquire(file)),
        'conflict',
      ),
    ).toBe(true)
    lock.release()
  })

  it('reports a conflict while the daemon named in a JSON lock is still running', async () => {
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    fs.writeFileSync(file, JSON.stringify({ pid: child.pid }))
    const err = conflict(() => InstanceLock.acquire(file))
    expect(err).toMatchObject({ code: 'conflict', message: expect.stringContaining(`pid ${child.pid}`) })
    expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify({ pid: child.pid }))
  })

  it('leaves a file that is neither a lock nor a database alone', () => {
    fs.writeFileSync(file, 'some notes')
    expect(conflict(() => InstanceLock.acquire(file))).toMatchObject({ code: 'internal' })
    expect(fs.readFileSync(file, 'utf8')).toBe('some notes')
  })
})

describe('InstanceLock when it cannot finish taking the lock', () => {
  it('lets go of the database lock if writing the pid file fails', () => {
    fs.mkdirSync(`${file}.pid`) // writing the pid file now fails with EISDIR
    expect(conflict(() => InstanceLock.acquire(file))).toMatchObject({ code: 'EISDIR' })
    fs.rmdirSync(`${file}.pid`)
    InstanceLock.acquire(file).release()
  })
})
