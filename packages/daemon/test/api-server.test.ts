import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createLogger, MemorySink } from '@orcagram/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ApiServer, type Route } from '../src/api-server.js'

let dir: string
let socketPath: string
let server: ApiServer | null = null
let logs: MemorySink

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-api-'))
  socketPath = path.join(dir, 'run', 'orcagram.sock')
  logs = new MemorySink()
})

afterEach(async () => {
  await server?.stop()
  server = null
  fs.rmSync(dir, { recursive: true, force: true })
})

async function serve(routes: Route[]): Promise<void> {
  server = new ApiServer({ routes, logger: createLogger({ sinks: [logs] }), socketPath, tcp: null })
  await server.start()
}

function get(pathname: string): Promise<{ status: number; body: { ok: boolean; error?: { code: string } } }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: pathname, method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) }),
      )
    })
    req.on('error', reject)
    req.end()
  })
}

describe('ApiServer', () => {
  it('answers a malformed percent-encoding in a path parameter with 400, not an internal error', async () => {
    await serve([{ method: 'GET', path: '/v1/questions/:id', handler: (ctx) => ({ id: ctx.params.id }) }])
    const res = await get('/v1/questions/%E0%A4%A')
    expect(res.status).toBe(400)
    expect(res.body.error?.code).toBe('invalid_request')
    expect(logs.records.filter((r) => r.level === 'error')).toEqual([])
    expect((await get('/v1/questions/a%20b')).body).toMatchObject({ ok: true, result: { id: 'a b' } })
  })

  it('restores the process umask as soon as the socket is bound, not after an await', async () => {
    const umask = () => {
      const current = process.umask(0o022)
      process.umask(current)
      return current
    }
    const before = umask()
    server = new ApiServer({ routes: [], logger: createLogger({ sinks: [] }), socketPath, tcp: null })
    const starting = server.start()
    expect(umask()).toBe(before)
    await starting
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600)
  })

  it('refuses to listen in a socket directory other users can enter', async () => {
    fs.mkdirSync(path.dirname(socketPath), { mode: 0o755 })
    fs.chmodSync(path.dirname(socketPath), 0o755)
    await expect(serve([])).rejects.toMatchObject({ code: 'forbidden' })
    expect(fs.existsSync(socketPath)).toBe(false)
  })

  it('tells a handler whether its response reached the client', async () => {
    const outcomes: boolean[] = []
    let clientGone!: () => void
    const gone = new Promise<void>((resolve) => {
      clientGone = resolve
    })
    await serve([
      {
        method: 'GET',
        path: '/ok',
        handler: (ctx) => {
          ctx.onResponse((delivered) => outcomes.push(delivered))
          return { fine: true }
        },
      },
      {
        method: 'GET',
        path: '/dropped',
        handler: async (ctx) => {
          ctx.onResponse((delivered) => outcomes.push(delivered))
          await gone // the client hangs up while the handler still works
          return { late: true }
        },
      },
      {
        method: 'GET',
        path: '/fails',
        handler: (ctx) => {
          ctx.onResponse((delivered) => outcomes.push(delivered))
          throw new Error('handler failed')
        },
      },
    ])
    await get('/ok')
    await get('/fails')
    await new Promise<void>((resolve) => {
      const req = http.request({ socketPath, path: '/dropped', method: 'GET' })
      req.on('error', () => resolve())
      req.end()
      setTimeout(() => req.destroy(), 50)
    })
    clientGone()
    await new Promise((r) => setTimeout(r, 50))
    expect(outcomes).toEqual([true, false, false])
  })
})
