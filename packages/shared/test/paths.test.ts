import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isOrcagramError } from '../src/errors.js'
import { ensureSocketDir, resolvePaths, verifySocketOwner } from '../src/paths.js'

const uid = process.getuid!()
let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-paths-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function thrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return null
}

describe('socket path', () => {
  it('falls back to a private per-user directory in the temp folder, never a bare /tmp file', () => {
    const paths = resolvePaths({
      env: {},
      platform: 'linux',
      homedir: `/home/${'x'.repeat(120)}`,
      tmpdir: '/tmp',
      uid: 1000,
    })
    expect(paths.socketPath).toBe('/tmp/orcagram-1000/orcagram.sock')
  })

  it('creates the socket directory 0700 and accepts it', () => {
    const socketDir = path.join(dir, 'orcagram-1')
    ensureSocketDir(socketDir, uid)
    expect(fs.statSync(socketDir).mode & 0o777).toBe(0o700)
    ensureSocketDir(socketDir, uid)
  })

  it('refuses a socket directory that is a link, too open, or another user’s', () => {
    const real = path.join(dir, 'real')
    fs.mkdirSync(real, { mode: 0o700 })
    const link = path.join(dir, 'link')
    fs.symlinkSync(real, link)
    expect(
      isOrcagramError(
        thrown(() => ensureSocketDir(link, uid)),
        'forbidden',
      ),
    ).toBe(true)

    const open = path.join(dir, 'open')
    fs.mkdirSync(open)
    fs.chmodSync(open, 0o777)
    expect(thrown(() => ensureSocketDir(open, uid))).toMatchObject({ code: 'forbidden', message: /0777/ })

    expect(thrown(() => ensureSocketDir(real, uid + 1))).toMatchObject({
      code: 'forbidden',
      message: /another user/,
    })
  })

  it('lets clients connect only to a socket owned by the current user', async () => {
    const socketPath = path.join(dir, 's.sock')
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      verifySocketOwner(socketPath, uid)
      expect(thrown(() => verifySocketOwner(socketPath, uid + 1))).toMatchObject({
        code: 'forbidden',
        message: /another user/,
      })
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
    const plain = path.join(dir, 'plain')
    fs.writeFileSync(plain, '')
    expect(thrown(() => verifySocketOwner(plain, uid))).toMatchObject({ code: 'forbidden' })
    expect(thrown(() => verifySocketOwner(path.join(dir, 'missing'), uid))).toMatchObject({
      code: 'daemon_unreachable',
    })
  })
})
