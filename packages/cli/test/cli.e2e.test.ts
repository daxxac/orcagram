import { CALLER_ENV_KEYS, LocalApiClient } from '@orcagram/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DaemonHarness, until } from '../../daemon/test/harness.js'
import { FakeBotApi } from '../../telegram-adapter/test/fake-bot-api.js'
import { main } from '../src/main.js'

/** The CLI against a real daemon (fake Telegram, fake orca), called the way an agent calls it. */

let h: DaemonHarness
let savedEnv: NodeJS.ProcessEnv
let stdout: string
let stderr: string

async function run(...argv: string[]): Promise<{ out: string; err: string; code: number }> {
  stdout = ''
  stderr = ''
  process.exitCode = 0
  await main(argv)
  const code = Number(process.exitCode ?? 0)
  process.exitCode = 0
  return { out: stdout, err: stderr, code }
}

beforeEach(async () => {
  savedEnv = { ...process.env }
  // This test may itself run inside an Orca terminal: replace the caller identity with the fake one.
  for (const key of CALLER_ENV_KEYS) delete process.env[key]
  process.env.ORCA_PANE_KEY = 'tA:lA'
  process.env.CLAUDECODE = '1'
  process.env.NO_COLOR = '1'
  h = new DaemonHarness('orcagram-cli-')
  await h.setup()
  process.env.ORCAGRAM_HOME = h.home
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += String(chunk)
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk)
    return true
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  process.env = savedEnv
  await h.teardown()
})

describe('orcagram CLI with a running daemon', () => {
  it('explains how to start Orcagram when the daemon is not running', async () => {
    const r = await run('notify', 'hello')
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/orcagram start/)
  })

  it('notify sends to the calling agent’s project topic', async () => {
    await h.startDaemon()
    const r = await run('notify', '--type', 'success', '--title', 'Build', 'All', 'green')
    expect(r).toMatchObject({ code: 0 })
    expect(r.out).toMatch(/^Sent to shop: https:\/\/t\.me\/c\//)
    const threadId = (await LocalApiClient.forPaths(h.paths, {}).projects()).projects[0]!.threadId
    const sent = h.telegram.callsTo('sendMessage').find((c) => String(c.body.text).includes('All green'))!
    expect(sent.body.message_thread_id).toBe(threadId)
    expect(String(sent.body.text)).toContain('Build')

    const json = await run('notify', '--json', 'Second')
    expect(JSON.parse(json.out)).toMatchObject({
      project: { name: 'shop' },
      routable: true,
      sessionId: 's-claude',
    })
  })

  it('ask blocks until the owner answers in Telegram and prints the answer', async () => {
    await h.startDaemon()
    const asking = run('ask', 'Ship it?', '--option', 'Yes=ship', '--option', 'No', '--wait', '20')
    const question = await until(() =>
      h.telegram
        .callsTo('sendMessage')
        .find((c) => String(c.body.text).includes('Ship it?') && FakeBotApi.messageId(c) !== undefined),
    )
    const keyboard = JSON.stringify(question.body.reply_markup)
    expect(keyboard).toContain('Yes')
    expect(keyboard).toContain('No')
    h.pushReply(Number(question.body.message_thread_id), FakeBotApi.messageId(question)!, 'not yet')
    const r = await asking
    expect(r.code).toBe(0)
    expect(r.out.trim()).toBe('not yet')
    // The answer went back to the asking command, not into the agent's terminal as well.
    expect(h.typed()).toEqual([])
  })

  it('ask without --wait returns at once; waiting and reply see the open question', async () => {
    await h.startDaemon()
    const r = await run('ask', 'Which region?')
    expect(r.code).toBe(2)
    const id = /^pending (\S+)/.exec(r.out)?.[1]
    expect(id).toBeTruthy()

    const waiting = await run('waiting')
    expect(waiting.out).toContain('Which region?')
    expect(waiting.out).toContain('shop')

    expect((await run('reply', id!)).code).toBe(2)
  })

  it('status, sessions, projects and doctor describe the running setup', async () => {
    await h.startDaemon()
    // The first poll answers at once, so polling is confirmed right after start.
    const client = LocalApiClient.forPaths(h.paths, {})
    await until(async () => (await client.status()).telegram.polling === 'running')
    const status = JSON.parse((await run('status', '--json')).out)
    expect(status.telegram).toMatchObject({
      connected: true,
      botUsername: 'orcagram_test_bot',
      polling: 'running',
    })
    expect(status.counts).toMatchObject({ projects: 1, topics: 1, liveSessions: 1 })

    expect((await run('sessions')).out).toMatch(/Claude Code.*shop/)
    expect((await run('projects')).out).toMatch(/topic\s+shop\s+🛍 shop/)

    const doctor = await run('doctor', '--json')
    const checks = JSON.parse(doctor.out) as Array<{ id: string; status: string; detail: string }>
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]))
    expect(byId.daemon?.status).toBe('ok')
    expect(byId['telegram.bot']?.status).toBe('ok')
    expect(byId['telegram.rights']?.status).toBe('ok')
    expect(byId.caller).toMatchObject({ status: 'ok' })
    expect(byId.caller?.detail).toMatch(/claude session in shop/)
  })

  it('projects set turns a project off', async () => {
    await h.startDaemon()
    const r = await run('projects', 'set', 'shop', '--mode', 'off')
    expect(r).toMatchObject({ code: 0, out: 'shop: off, topic "🛍 shop"\n' })
    const unknown = await run('projects', 'set', 'nope', '--mode', 'off')
    expect(unknown.code).toBe(1)
    expect(unknown.err).toMatch(/No project "nope"/)
  })
})
