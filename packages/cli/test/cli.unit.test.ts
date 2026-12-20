import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolvePaths } from '@orcagram/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CodexConfigError,
  codexBlock,
  currentServer,
  headerPath,
  withCodexBlock,
} from '../src/codex-config.js'
import { parseOption } from '../src/commands/agent.js'
import { lastLines } from '../src/commands/info.js'
import { claudeEntryMatches, linkTarget, type McpLaunch, parseClaudeEntry } from '../src/commands/mcp.js'
import { installPlugin } from '../src/plugin.js'
import { installShim, nodeSupported, removeShim, stableNodePath } from '../src/runtime.js'
import { renderPlist, servicePath } from '../src/service.js'

let tmp: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-cli-unit-'))
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('ask options', () => {
  it('reads "Label" and "Label=value"', () => {
    expect(parseOption('Yes')).toEqual({ label: 'Yes', value: 'Yes' })
    expect(parseOption('Ship it=deploy to prod')).toEqual({ label: 'Ship it', value: 'deploy to prod' })
    expect(parseOption('a=b=c')).toEqual({ label: 'a', value: 'b=c' })
    expect(() => parseOption('=x')).toThrow(/Invalid --option/)
    expect(() => parseOption('  ')).toThrow(/Invalid --option/)
    expect(() => parseOption('Yes=')).toThrow(/Invalid --option/)
  })
})

describe('runtime', () => {
  it('records node by a PATH entry that survives upgrades of a versioned install', () => {
    const cellar = path.join(tmp, 'Cellar', 'node', '25.9.0', 'bin')
    const bin = path.join(tmp, 'bin')
    fs.mkdirSync(cellar, { recursive: true })
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(cellar, 'node'), '')
    fs.symlinkSync(path.join(cellar, 'node'), path.join(bin, 'node'))
    const real = path.join(cellar, 'node')
    expect(stableNodePath({ PATH: `/nonexistent:relative:${bin}` }, real)).toBe(path.join(bin, 'node'))
    // No PATH entry leads to the running binary: keep its own path.
    expect(stableNodePath({ PATH: '/usr/bin' }, real)).toBe(real)
  })
})

describe('launchd service', () => {
  const runtime = { node: '/opt/node & co/bin/node', script: '/data/runtime/orcagram.mjs', version: '0.1.0' }

  it('renders a valid plist that runs the installed runtime with a usable PATH', () => {
    const paths = resolvePaths({ env: { ORCAGRAM_HOME: path.join(tmp, 'home') } })
    const plist = renderPlist(runtime, paths)
    expect(plist).toContain('<string>/opt/node &amp; co/bin/node</string>')
    expect(plist).toContain('<string>daemon</string>')
    expect(plist).toContain('<string>en_US.UTF-8</string>')
    expect(plist).toContain(`<string>${path.join(tmp, 'home')}</string>`)
    // The default data folder needs no ORCAGRAM_HOME.
    expect(renderPlist(runtime, resolvePaths({ env: {} }))).not.toContain('ORCAGRAM_HOME')
    if (process.platform === 'darwin') {
      const file = path.join(tmp, 'orcagram.plist')
      fs.writeFileSync(file, plist)
      const lint = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' })
      expect(lint.stdout).toContain('OK')
    }
  })

  it('builds PATH from where the tools live, never from the calling shell', () => {
    const tools = path.join(tmp, 'tools')
    fs.mkdirSync(tools)
    const dirs = servicePath('/usr/bin/node', [path.join(tools, 'orca'), null, 'relative/whisper']).split(':')
    expect(dirs[0]).toBe('/usr/bin')
    expect(dirs).toContain(tools)
    expect(dirs).toContain('/bin')
    expect(dirs.filter((d) => d === '/usr/bin')).toHaveLength(1)
    expect(dirs).not.toContain('relative')
    // Directories that do not exist (here the runtime's made-up node) are left out.
    const paths = resolvePaths({ env: { ORCAGRAM_HOME: path.join(tmp, 'home') } })
    const plist = renderPlist(runtime, paths, { tools: [path.join(tools, 'orca')] })
    expect(plist).toContain(`<string>${tools}:`)
  })

  it('passes an absolute ORCAGRAM_HOME to the service', () => {
    const cwd = process.cwd()
    process.chdir(tmp)
    try {
      const paths = resolvePaths({ env: { ORCAGRAM_HOME: 'rel-home' } })
      const plist = renderPlist(runtime, paths)
      expect(plist).toContain(`<string>${path.join(process.cwd(), 'rel-home')}</string>`)
    } finally {
      process.chdir(cwd)
    }
  })
})

describe('agent integration', () => {
  const launch: McpLaunch = { command: '/usr/local/bin/node', args: ['/data/orcagram.mjs', 'mcp'], env: {} }
  const server = (command = launch.command, env: Record<string, string> = {}) => ({
    command,
    args: launch.args,
    env_vars: ['ORCA_PANE_KEY', 'ORCA_TERMINAL_HANDLE'],
    env,
  })

  it('writes the Codex entry Orca terminal identity needs, and nothing secret', () => {
    const block = codexBlock(server())
    expect(block).toContain('[mcp_servers.orcagram]')
    expect(currentServer(block)).toEqual({
      command: '/usr/local/bin/node',
      args: ['/data/orcagram.mjs', 'mcp'],
      env_vars: ['ORCA_PANE_KEY', 'ORCA_TERMINAL_HANDLE'],
    })
    expect(currentServer(codexBlock(server(undefined, { ORCAGRAM_HOME: '/d "x"' })))).toMatchObject({
      env: { ORCAGRAM_HOME: '/d "x"' },
    })
  })

  it('replaces only Orcagram’s tables and keeps every other setting, comment and table', () => {
    const user = [
      'model = "o5" # mine',
      '',
      '[[profiles]]',
      'name = "a"',
      '',
      '# Added by `orcagram mcp install`: Telegram notifications and questions for the user.',
      '[mcp_servers.orcagram] # old',
      'command = "/old/node"',
      'args = ["x"]',
      '',
      '[mcp_servers.orcagram.env]',
      'ORCAGRAM_HOME = "/old"',
      '',
      '[[profiles]]',
      'name = "b"',
      '',
      '[model_providers.x] # mine',
      'base = """',
      '[mcp_servers.orcagram]',
      '"""',
      '',
    ].join('\n')
    const block = codexBlock(server('/new/node', { ORCAGRAM_HOME: '/new' }))
    const updated = withCodexBlock(user, block)
    expect(updated).toContain('model = "o5" # mine')
    expect(updated).not.toContain('/old')
    // One real header, plus the same text inside the user's multi-line string.
    expect(updated.match(/^\[mcp_servers\.orcagram\]$/gm)).toHaveLength(2)
    expect(currentServer(updated)).toEqual(currentServer(block))
    // The multi-line string that looks like a header is data, and stays.
    expect(updated).toContain('base = """\n[mcp_servers.orcagram]\n"""')
    expect(updated).toContain('[[profiles]]\nname = "a"')
    expect(updated).toContain('[[profiles]]\nname = "b"')
    expect(withCodexBlock('a = 1\n', block)).toBe(`a = 1\n\n${block}`)
    expect(withCodexBlock('', block)).toBe(block)
  })

  it('keeps the comments that introduce the next table, line endings and odd but valid TOML', () => {
    const block = codexBlock(server('/new/node'))
    const user = [
      '[mcp_servers.orcagram]',
      'command = "/old/node"',
      '',
      '# Note for profiles',
      '[profiles.fast]',
      `quote = '"""'`,
      '["\\U0001F600"]',
      'x = 1',
      '',
    ].join('\r\n')
    const updated = withCodexBlock(user, block)
    expect(updated).toContain('# Note for profiles\r\n[profiles.fast]')
    expect(updated).not.toMatch(/[^\r]\n/)
    expect(updated).not.toContain('/old/node')
    expect(currentServer(updated)).toEqual(currentServer(block))
    expect(headerPath('["\\U0001F600"]')).toEqual(['😀'])
    expect(headerPath('["\\q"]')).toBeNull()
  })

  it('refuses configs it cannot edit safely instead of writing them', () => {
    const block = codexBlock(server())
    expect(() => withCodexBlock('a = [', block)).toThrow(CodexConfigError)
    expect(() => withCodexBlock('[mcp_servers]\norcagram = { command = "x" }\n', block)).toThrow(/by hand/)
    expect(() => withCodexBlock('mcp_servers.orcagram.command = "x"\n', block)).toThrow(CodexConfigError)
  })

  it('reads table headers with quoted keys and comments', () => {
    expect(headerPath('[mcp_servers.orcagram] # note')).toEqual(['mcp_servers', 'orcagram'])
    expect(headerPath('  [ mcp_servers . "orcagram" ]')).toEqual(['mcp_servers', 'orcagram'])
    expect(headerPath("[[a.'b c']]")).toEqual(['a', 'b c'])
    expect(headerPath('x = [1]')).toBeNull()
    expect(headerPath('[a]]')).toBeNull()
  })

  it('tells an up-to-date Claude Code entry from a stale one, environment included', () => {
    const output = (command: string, env = '') =>
      `orcagram:\n  Scope: User config (available in all your projects)\n  Type: stdio\n  Command: ${command}\n  Args: /data/orcagram.mjs mcp\n${env}\nTo remove this server, run: claude mcp remove orcagram -s user\n`
    const entry = parseClaudeEntry(output('/usr/local/bin/node'))
    expect(entry.scope).toBe('user')
    expect(claudeEntryMatches(entry, launch)).toBe(true)
    expect(claudeEntryMatches(parseClaudeEntry(output('/old/node')), launch)).toBe(false)
    const withHome = parseClaudeEntry(
      output('/usr/local/bin/node', '  Environment:\n    ORCAGRAM_HOME=/old\n'),
    )
    expect(withHome.env).toEqual({ ORCAGRAM_HOME: '/old' })
    expect(claudeEntryMatches(withHome, launch)).toBe(false)
    expect(claudeEntryMatches(withHome, { ...launch, env: { ORCAGRAM_HOME: '/old' } })).toBe(true)
    expect(
      parseClaudeEntry('orcagram:\n  Scope: Local config (private to you in this project)\n').scope,
    ).toBe('local')
  })

  it('edits the file a config symlink points to, even before that file exists', () => {
    const target = path.join(tmp, 'dotfiles', 'codex.toml')
    fs.mkdirSync(path.dirname(target))
    const link = path.join(tmp, 'config.toml')
    fs.symlinkSync(target, link)
    expect(linkTarget(link)).toBe(target)
    fs.writeFileSync(target, '')
    expect(linkTarget(link)).toBe(fs.realpathSync(target))
    expect(linkTarget(path.join(tmp, 'plain.toml'))).toBe(path.join(tmp, 'plain.toml'))
  })

  it('installs the orcagram shim only on PATH and never over a foreign file', () => {
    const bin = path.join(tmp, '.local', 'bin')
    const rt = { node: '/usr/bin/node', script: "/data/it's/orcagram.mjs", version: '0.1.0' }

    expect(installShim(rt, { PATH: '/usr/bin' }, tmp)).toMatchObject({ installed: false })

    const env = { PATH: `${bin}:/usr/bin` }
    const ok = installShim(rt, env, tmp)
    expect(ok).toMatchObject({ installed: true, path: path.join(bin, 'orcagram') })
    const shim = fs.readFileSync(ok.path!, 'utf8')
    expect(shim).toContain(`exec /usr/bin/node '/data/it'\\''s/orcagram.mjs' "$@"`)
    expect(fs.statSync(ok.path!).mode & 0o777).toBe(0o755)
    expect(removeShim(tmp)).toBe(ok.path)

    fs.writeFileSync(path.join(bin, 'orcagram'), '#!/bin/sh\necho mine\n')
    expect(installShim(rt, env, tmp)).toMatchObject({ installed: false })
    expect(removeShim(tmp)).toBeNull()
    expect(fs.readFileSync(path.join(bin, 'orcagram'), 'utf8')).toContain('echo mine')
  })
})

describe('logs', () => {
  it('prints the last lines, reading back across chunks and multi-byte characters', () => {
    const file = path.join(tmp, 'daemon.log')
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i} — привет ✓`)
    fs.writeFileSync(file, `${lines.join('\n')}\n`)
    const size = fs.statSync(file).size
    expect(lastLines(file, size, 3)).toBe(`${lines.slice(-3).join('\n')}\n`)
    expect(lastLines(file, size, 4000)).toBe(`${lines.slice(-4000).join('\n')}\n`)
    expect(lastLines(file, size, 0)).toBe('')
    fs.writeFileSync(file, 'only line without newline')
    expect(lastLines(file, fs.statSync(file).size, 10)).toBe('only line without newline\n')
  })
})

describe('Node.js version', () => {
  it('needs 22.16 or newer, matching engines.node', () => {
    expect(nodeSupported('22.15.0')).toBe(false)
    expect(nodeSupported('20.19.0')).toBe(false)
    expect(nodeSupported('22.16.0')).toBe(true)
    expect(nodeSupported('24.1.0')).toBe(true)
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.engines.node).toBe('>=22.16')
  })
})

describe('Orca plugin install', () => {
  it('passes the fingerprint the person approved, and reports what Orca asks to grant', async () => {
    const calls = path.join(tmp, 'calls.log')
    const fake = path.join(tmp, 'orca')
    fs.writeFileSync(
      fake,
      `#!/bin/sh
echo "$*" >> '${calls}'
case "$*" in
  *--approve=ap1-x*) echo '{"ok":true,"result":{"pluginKey":"local.orcagram"}}' ;;
  *) echo '{"ok":false,"error":{"code":"approval_required","message":"m","data":{"pluginKey":"local.orcagram","version":"0.1.0","approvalFingerprint":"ap1-x","grants":{"executionDescription":"Runs code","capabilities":[{"description":"Resume agents"}]}}}}'; exit 3 ;;
esac
`,
      { mode: 0o755 },
    )
    const asked = await installPlugin(fake, '/plugin dir')
    expect(asked).toEqual({
      status: 'approval',
      request: {
        pluginKey: 'local.orcagram',
        version: '0.1.0',
        fingerprint: 'ap1-x',
        grants: ['Runs code', 'Resume agents'],
      },
    })
    expect(await installPlugin(fake, '/plugin dir', 'ap1-x')).toEqual({
      status: 'installed',
      pluginKey: 'local.orcagram',
    })
    expect(fs.readFileSync(calls, 'utf8').trim().split('\n')).toEqual([
      'plugin install /plugin dir --json',
      'plugin install /plugin dir --approve=ap1-x --json',
    ])
  })
})
