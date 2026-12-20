import fs from 'node:fs'
import http from 'node:http'
import { Engine } from '@orcagram/core'
import { clearRegisteredSecrets, createLogger, LocalApiClient, redactSecrets } from '@orcagram/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveConfig } from '../src/config-file.js'
import { Daemon } from '../src/daemon.js'
import { InstanceLock } from '../src/lock.js'
import { FileSecretStore } from '../src/secrets.js'
import { CHAT_ID, DaemonHarness, FAKE_ORCA, OWNER, until } from './harness.js'

let h: DaemonHarness

function rawRequest(
  port: number,
  headers: Record<string, string>,
  pathname = '/v1/health',
): Promise<{ status: number; body: { ok: boolean; error?: { code: string } } }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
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

beforeEach(async () => {
  h = new DaemonHarness('orcagram-daemon-')
  await h.setup()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await h.teardown()
})

describe('daemon end to end (fake Telegram, fake orca)', () => {
  it('routes a notification and its reply, survives a restart, and ignores strangers', async () => {
    await h.startDaemon()
    const client = LocalApiClient.forPaths(h.paths, {})
    expect(await client.health()).toMatchObject({ service: 'orcagram', configured: true })

    // The engine syncs projects at start: the topic exists already, and a second sync is a no-op.
    expect(h.telegram.callsTo('createForumTopic').map((c) => c.body.name)).toEqual(['🛍 shop'])
    expect((await client.sync()).topicsCreated).toEqual([])
    const threadId = (await client.projects()).projects[0]!.threadId!
    expect(threadId).toBeGreaterThan(0)

    const sent = await client.notify({
      type: 'question',
      message: 'Deploy now?',
      caller: { env: { ORCA_PANE_KEY: 'tA:lA', CLAUDECODE: '1' }, cwd: '/work/shop' },
    })
    const question = h.telegram
      .callsTo('sendMessage')
      .find((c) => String(c.body.text).includes('Deploy now?'))!
    expect(question.body.message_thread_id).toBe(threadId)
    const messageId = sent.messageIds[0]!

    // A stranger replies first, then the owner; both in the same topic, handled in order.
    h.pushReply(threadId, messageId, 'rm -rf /', 999)
    h.pushReply(threadId, messageId, 'Yes, deploy')
    await until(() => h.typed().some((t) => t.includes('Yes, deploy')))
    expect(h.typed()).toEqual(['(Telegram reply to: "Deploy now?")\nYes, deploy'])

    // Restart: a new daemon over the same database still knows where the old message belongs.
    await h.daemons[0]!.stop()
    await h.startDaemon()
    h.pushReply(threadId, messageId, 'And tag it')
    await until(() => h.typed().some((t) => t.includes('And tag it')))
    expect(h.typed()).toHaveLength(2)
    expect(h.typed().some((t) => t.includes('rm -rf'))).toBe(false)
  })

  it('leaves messages sent before Orcagram was connected to the bot alone', async () => {
    // A message waiting in the bot's queue from before (e.g. for a replaced webhook).
    h.pushReply(1, 1, 'old message for someone else')
    await h.startDaemon()
    const client = LocalApiClient.forPaths(h.paths, {})
    await until(async () => (await client.status()).telegram.polling === 'running')
    const threadId = (await client.projects()).projects[0]!.threadId!
    const sent = await client.notify({
      type: 'question',
      message: 'Fresh question?',
      caller: { env: { ORCA_PANE_KEY: 'tA:lA' }, cwd: '/work/shop' },
    })
    h.pushReply(threadId, sent.messageIds[0]!, 'fresh answer')
    await until(() => h.typed().length > 0)
    expect(h.typed()).toEqual(['(Telegram reply to: "Fresh question?")\nfresh answer'])
    expect(h.logs.records.some((r) => r.msg === 'skipped updates sent before Orcagram was connected')).toBe(
      true,
    )
  })

  it('serves the API only to the user: private socket, token and Host checks on TCP', async () => {
    const daemon = await h.startDaemon()
    expect(fs.statSync(h.paths.socketPath).mode & 0o777).toBe(0o600)
    expect(fs.statSync(h.paths.home).mode & 0o777).toBe(0o700)
    const port = Number(fs.readFileSync(h.paths.apiPortFile, 'utf8'))
    const token = fs.readFileSync(h.paths.apiTokenFile, 'utf8').trim()
    expect(fs.statSync(h.paths.apiTokenFile).mode & 0o777).toBe(0o600)

    const host = `127.0.0.1:${port}`
    expect((await rawRequest(port, { host })).status).toBe(401)
    expect((await rawRequest(port, { host, authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await rawRequest(port, { host, authorization: `Bearer ${token}` })).status).toBe(200)
    expect(
      (await rawRequest(port, { host: `evil.example:${port}`, authorization: `Bearer ${token}` })).status,
    ).toBe(403)
    expect(
      (await rawRequest(port, { host, authorization: `Bearer ${token}`, origin: 'https://evil.example' }))
        .status,
    ).toBe(403)
    expect((await rawRequest(port, { host, authorization: `Bearer ${token}` }, '/v1/nope')).status).toBe(404)

    const tcp = new LocalApiClient({ kind: 'tcp', host: '127.0.0.1', port, token })
    expect((await tcp.status()).telegram).toMatchObject({
      connected: true,
      botUsername: 'orcagram_test_bot',
      chatTitle: 'Lab',
    })
    expect(daemon.health().configured).toBe(true)
  })

  it('runs one daemon per user and shuts down cleanly on request', async () => {
    const daemon = await h.startDaemon()
    const second = new Daemon({
      paths: h.paths,
      secrets: new FileSecretStore(h.secretsFile),
      logger: createLogger({ sinks: [] }),
    })
    await expect(second.start()).rejects.toThrow(/already running/)
    // The refused daemon must not have touched the running one's socket.
    expect(await LocalApiClient.forPaths(h.paths, {}).health()).toMatchObject({ configured: true })

    await LocalApiClient.forPaths(h.paths, {}).shutdown()
    await daemon.stopped
    // The lock is free again (its file stays: deleting it would race a waiting process).
    InstanceLock.acquire(h.paths.lockFile).release()
    expect(fs.existsSync(`${h.paths.lockFile}.pid`)).toBe(false)
    expect(fs.existsSync(h.paths.socketPath)).toBe(false)
  })

  it('runs unconfigured until init, then picks up the configuration on reload', async () => {
    fs.rmSync(h.paths.configFile)
    await h.startDaemon()
    const client = LocalApiClient.forPaths(h.paths, {})
    expect((await client.health()).configured).toBe(false)
    await expect(client.notify({ message: 'hi' })).rejects.toMatchObject({ code: 'not_configured' })

    saveConfig(h.paths.configFile, {
      locale: 'ru',
      telegram: { chatId: String(CHAT_ID), ownerIds: [String(OWNER)], apiBaseUrl: h.telegram.url },
      host: { orcaBin: FAKE_ORCA },
      api: { tcp: false },
      dashboard: { enabled: false },
    })
    await client.request('POST', '/v1/reload', {})
    expect((await client.health()).configured).toBe(true)
    expect(h.telegram.callsTo('setMyCommands').length).toBeGreaterThan(0)
  })

  it('redacts the local API token and the speech API key everywhere once the daemon runs', async () => {
    clearRegisteredSecrets()
    const voiceKey = 'speech-service-key-0123456789'
    new FileSecretStore(h.secretsFile).set('voice-api-key', voiceKey)
    h.writeConfig({ voice: { engine: 'openai-api', apiKeySecret: 'voice-api-key' } })
    await h.startDaemon()
    const apiToken = fs.readFileSync(h.paths.apiTokenFile, 'utf8').trim()
    expect(redactSecrets(`token ${apiToken} key ${voiceKey}`)).toBe('token ‹redacted› key ‹redacted›')
  })

  it('reports an engine that failed to start instead of claiming to be configured', async () => {
    fs.rmSync(h.paths.configFile)
    const daemon = await h.startDaemon()
    h.writeConfig()
    const start = vi.spyOn(Engine.prototype, 'start').mockRejectedValueOnce(new Error('store unavailable'))
    await daemon.reload()
    expect(start).toHaveBeenCalledTimes(1)
    const client = LocalApiClient.forPaths(h.paths, {})
    expect(await client.health()).toMatchObject({
      configured: false,
      lastError: expect.stringContaining('store unavailable'),
    })
    const status = await client.status()
    expect(status.telegram).toMatchObject({
      polling: 'stopped',
      lastError: expect.stringContaining('store unavailable'),
    })
    await expect(client.notify({ message: 'hi' })).rejects.toMatchObject({ code: 'not_configured' })
    expect(h.telegram.callsTo('getUpdates')).toEqual([])

    await daemon.reload()
    expect(await client.health()).toMatchObject({ configured: true, lastError: null })
  })

  it('finishes a reload before stopping and refuses reloads once stopping', async () => {
    const daemon = await h.startDaemon()
    // The reload is caught in the middle of starting the engine when the stop arrives.
    const start = Engine.prototype.start
    let entered!: () => void
    const inStart = new Promise<void>((resolve) => {
      entered = resolve
    })
    vi.spyOn(Engine.prototype, 'start').mockImplementation(async function (this: Engine) {
      entered()
      await new Promise((r) => setTimeout(r, 300))
      return start.call(this)
    })
    const reloading = daemon.reload()
    await inStart
    const stopping = daemon.stop('test')
    await expect(daemon.reload()).rejects.toMatchObject({ code: 'conflict' })
    await expect(reloading).resolves.toBeUndefined()
    await stopping
    // Nothing the reload started outlives the stop: the poller does not ask Telegram again.
    const polls = h.telegram.callsTo('getUpdates').length
    await new Promise((r) => setTimeout(r, 400))
    expect(h.telegram.callsTo('getUpdates')).toHaveLength(polls)
    await expect(daemon.reload()).rejects.toMatchObject({ code: 'conflict' })
  })

  it('stops promptly while the start waits for a Telegram that never answers', async () => {
    h.telegram.on('getMe', () => new Promise(() => undefined)) // black-holed
    const daemon = h.createDaemon()
    const starting = daemon.start()
    await until(() => h.telegram.callsTo('getMe').length > 0)
    const asked = Date.now()
    await daemon.stop('test')
    expect(Date.now() - asked).toBeLessThan(3_000)
    await expect(starting).resolves.toBeUndefined()
    expect(daemon.health().configured).toBe(false)
    expect(h.telegram.callsTo('getUpdates')).toEqual([])
  })

  it('keeps the database open until an engine start interrupted by stop has finished', async () => {
    const start = Engine.prototype.start
    let entered!: () => void
    const inStart = new Promise<void>((resolve) => {
      entered = resolve
    })
    let outcome: 'pending' | 'finished' | Error = 'pending'
    vi.spyOn(Engine.prototype, 'start').mockImplementation(async function (this: Engine) {
      entered()
      // Slow, like a Telegram call the start is waiting for; then it goes on and uses the store.
      await new Promise((r) => setTimeout(r, 300))
      try {
        await start.call(this)
        outcome = 'finished'
      } catch (err) {
        outcome = err as Error
        throw err
      }
    })
    const daemon = h.createDaemon()
    const starting = daemon.start()
    await inStart
    await daemon.stop('test')
    expect(outcome).toBe('finished')
    await expect(starting).resolves.toBeUndefined()
    expect(daemon.health().configured).toBe(false)
  })
})
