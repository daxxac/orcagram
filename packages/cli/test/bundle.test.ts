import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { LocalApiClient } from '@orcagram/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DaemonHarness, FAKE_ORCA, until } from '../../daemon/test/harness.js'
import { FakeBotApi } from '../../telegram-adapter/test/fake-bot-api.js'
import { buildBundle } from '../build.mjs'

/** The published artifact: one self-contained file that must run with plain `node`. */

let dir: string
let bundle: string

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-bundle-'))
  bundle = (await buildBundle(path.join(dir, 'orcagram.mjs'))).outfile
}, 60_000)

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/**
 * Async run: commands that reach Telegram need the fake Bot API, which lives in this process and
 * would be frozen by a synchronous child.
 */
function cliAsync(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [bundle, ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, ORCAGRAM_HOME: path.join(dir, 'home'), NO_COLOR: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (c: Buffer) => {
    stdout += c.toString()
  })
  child.stderr.on('data', (c: Buffer) => {
    stderr += c.toString()
  })
  return new Promise((resolve) => child.once('close', (status) => resolve({ status, stdout, stderr })))
}

function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [bundle, ...args], {
    encoding: 'utf8',
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, ORCAGRAM_HOME: path.join(dir, 'home'), NO_COLOR: '1', ...env },
    timeout: 30_000,
  })
}

describe('bundled CLI', () => {
  it('runs without warnings and prints help', () => {
    const r = cli(['help'])
    expect(r.status).toBe(0)
    expect(r.stderr).toBe('')
    expect(r.stdout).toContain('Who is waiting for me?')
  })

  it('plays the demo with the real engine', () => {
    const r = cli(['demo', '--fast'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('typed into codex (main)')
    expect(r.stdout).toContain('Nothing was typed into the shell.')
  })

  it('carries the Orca plugin and never approves it without a person at the terminal', () => {
    // A stand-in for `orca` that records its argv and asks for approval.
    const fake = path.join(dir, 'fake-orca')
    const calls = path.join(dir, 'orca-calls.log')
    const catalogInstalled = path.join(dir, 'catalog-installed')
    fs.writeFileSync(
      fake,
      `#!/bin/sh
echo "$*" >> '${calls}'
if [ "$1 $2" = "plugin list" ]; then
  if [ -f '${catalogInstalled}' ]; then plugins='[{"pluginKey":"daxxac.orcagram"}]'; else plugins='[]'; fi
  echo "{\\"ok\\":true,\\"result\\":{\\"plugins\\":$plugins}}"
  exit 0
fi
echo '{"ok":false,"error":{"code":"approval_required","message":"needs approval","data":{"pluginKey":"local.orcagram","version":"0.1.0","approvalFingerprint":"ap1-test","grants":{"executionDescription":"Runs its own code","capabilities":[{"description":"Start and resume agents"}]}}}}'
exit 3
`,
      { mode: 0o755 },
    )
    const home = path.join(dir, 'home')
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ host: { orcaBin: fake } }))
    try {
      const asked = cli(['plugin', 'install', '--json'])
      expect(asked.status).toBe(3)
      expect(JSON.parse(asked.stdout)).toMatchObject({
        status: 'approval_required',
        fingerprint: 'ap1-test',
        grants: ['Runs its own code', 'Start and resume agents'],
      })
      const text = cli(['plugin', 'install'])
      expect(text.status).toBe(3)
      expect(text.stdout).toContain('Start and resume agents')
      // There is no flag that approves on the person's behalf.
      expect(cli(['plugin', 'install', '--yes']).status).not.toBe(0)
      expect(fs.readFileSync(calls, 'utf8')).not.toContain('--approve')

      const pluginDir = path.join(home, 'orca-plugin')
      const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'orca-plugin.json'), 'utf8'))
      expect(manifest).toMatchObject({ id: 'orcagram', main: 'worker.mjs' })
      expect(fs.readFileSync(path.join(pluginDir, 'worker.mjs'), 'utf8')).toContain('orca-plugin')
      expect(JSON.parse(fs.readFileSync(path.join(pluginDir, 'orcagram-home.json'), 'utf8'))).toEqual({
        home,
      })

      // The plugin from Orca's catalog is enough: no second copy, no second bridge.
      fs.writeFileSync(catalogInstalled, '')
      const before = fs.readFileSync(calls, 'utf8')
      const catalog = cli(['plugin', 'install'])
      expect(catalog.status).toBe(0)
      expect(catalog.stdout).toContain('daxxac.orcagram is already installed')
      expect(fs.readFileSync(calls, 'utf8').slice(before.length)).not.toContain('plugin install')
    } finally {
      fs.rmSync(path.join(home, 'config.json'))
    }
  })

  it('stores no empty speech API key', () => {
    const r = cli(['voice', 'key', '--stdin'])
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('nothing was stored')
  })

  it('serves MCP over stdio and explains a stopped daemon', async () => {
    const child = spawn(process.execPath, [bundle, 'mcp'], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, ORCAGRAM_HOME: path.join(dir, 'home') },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const lines = readline.createInterface({ input: child.stdout })
    const pending = new Map<number, (msg: { result?: Record<string, unknown> }) => void>()
    lines.on('line', (line) => {
      const msg = JSON.parse(line) as { id?: number; result?: Record<string, unknown> }
      if (msg.id !== undefined) pending.get(msg.id)?.(msg)
    })
    let nextId = 1
    const request = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<{ result?: Record<string, unknown> }>((resolve) => {
        const id = nextId++
        pending.set(id, resolve)
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })

    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'bundle-test', version: '1' },
    })
    expect(init.result?.serverInfo).toMatchObject({ name: 'orcagram' })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

    const tools = await request('tools/list')
    const names = ((tools.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name).sort()
    expect(names).toEqual([
      'ask_user',
      'get_connection_status',
      'get_reply',
      'notify_user',
      'send_file',
      'send_screenshot',
    ])

    const call = await request('tools/call', { name: 'notify_user', arguments: { message: 'hi' } })
    expect(call.result?.isError).toBe(true)
    expect(JSON.stringify(call.result?.content)).toContain('orcagram start')

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
    child.stdin.end()
    expect(await exited).toBe(0)
  }, 30_000)

  it('runs the daemon and notify over real HTTP: Bot API calls, topic, reply routing, SIGTERM', async () => {
    const h = new DaemonHarness('orcagram-bundle-e2e-')
    await h.setup()
    // The daemon hands `orca` a minimal environment, so the fake learns its world from a wrapper.
    const orca = path.join(h.home, 'orca')
    fs.writeFileSync(
      orca,
      `#!/bin/sh\nFAKE_ORCA_STATE='${h.worldFile}' exec '${process.execPath}' '${FAKE_ORCA}' "$@"\n`,
      { mode: 0o755 },
    )
    h.writeConfig({ host: { orcaBin: orca, pollIntervalMs: 1000 } })
    const env = {
      ORCAGRAM_HOME: h.home,
      ORCAGRAM_SECRET_TELEGRAM_BOT_TOKEN: h.telegram.token,
    }
    const daemon = spawn(process.execPath, [bundle, 'daemon'], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let daemonErr = ''
    daemon.stderr.on('data', (c: Buffer) => {
      daemonErr += c.toString()
    })
    const exited = new Promise<number | null>((resolve) => daemon.once('exit', resolve))
    try {
      const client = LocalApiClient.forPaths(h.paths, {})
      await until(async () => (await client.health().catch(() => null))?.configured, 20_000)
      await until(async () => (await client.status()).telegram.polling === 'running', 20_000)
      expect(h.telegram.callsTo('createForumTopic').map((c) => c.body.name)).toEqual(['🛍 shop'])

      const r = await cliAsync(['notify', '--type', 'question', 'Bundled', 'question?'], {
        ...env,
        ORCA_PANE_KEY: 'tA:lA',
      })
      expect(r.stderr).toBe('')
      expect(r.status).toBe(0)
      expect(r.stdout).toMatch(/^Sent to shop: /)
      const sent = h.telegram
        .callsTo('sendMessage')
        .find((c) => String(c.body.text).includes('Bundled question?'))!
      h.pushReply(Number(sent.body.message_thread_id), FakeBotApi.messageId(sent)!, 'yes from the phone')
      await until(() => h.typed().length > 0, 20_000)
      expect(h.typed()).toEqual(['(Telegram reply to: "Bundled question?")\nyes from the phone'])
    } finally {
      daemon.kill('SIGTERM')
      expect(await exited).toBe(0)
      await h.teardown()
    }
    expect(daemonErr).not.toMatch(/DeprecationWarning|Error/)
  }, 60_000)
})
