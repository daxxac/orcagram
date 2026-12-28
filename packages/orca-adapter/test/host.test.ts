import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isOrcagramError, silentLogger } from '@orcagram/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cliEnvironment, flag, OrcaCli, OrcaCliError, resolveOrcaBin, safeId } from '../src/cli.js'
import { OrcaAgentHost } from '../src/host.js'

const FAKE = fileURLToPath(new URL('./fake-orca.mjs', import.meta.url))

interface World {
  projects: unknown[]
  worktrees: unknown[]
  agents: Array<Record<string, unknown>>
  terminals: Array<Record<string, unknown>>
  exited?: string[]
  fail?: Record<string, unknown>
  screens?: Record<string, string[]>
  transcripts?: Record<string, unknown[]>
  turnStates?: Record<string, string>
  installed?: unknown[]
  status?: unknown
}

let dir: string
let statePath: string
let world: World

function save(): void {
  fs.writeFileSync(statePath, JSON.stringify(world))
}

function calls(): string[][] {
  if (!fs.existsSync(`${statePath}.log`)) return []
  return fs
    .readFileSync(`${statePath}.log`, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[])
}

function cli(timeoutMs?: number): OrcaCli {
  return new OrcaCli({ bin: FAKE, timeoutMs, env: { PATH: process.env.PATH, FAKE_ORCA_STATE: statePath } })
}

function host(): OrcaAgentHost {
  return new OrcaAgentHost({ cli: cli(), logger: silentLogger })
}

const terminal = (
  handle: string,
  pane: string,
  agentIdentity: string | null,
  extra: Record<string, unknown> = {},
) => {
  const [tabId, leafId] = pane.split(':')
  return {
    handle,
    tabId,
    leafId,
    incarnationId: `inc-${handle}`,
    connected: true,
    writable: true,
    orphaned: false,
    worktreeId: 'r-shop::/work/shop',
    worktreePath: '/work/shop',
    branch: 'refs/heads/main',
    agentIdentity,
    ...extra,
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-orca-'))
  statePath = path.join(dir, 'world.json')
  fs.chmodSync(FAKE, 0o755)
  world = {
    projects: [
      { id: 'github:acme/shop', displayName: 'shop', kind: 'git', sourceRepoIds: ['r-shop'] },
      { id: 'repo:r-blog', displayName: 'blog', kind: 'git', sourceRepoIds: ['r-blog'] },
    ],
    worktrees: [
      {
        id: 'r-shop::/work/shop',
        repoId: 'r-shop',
        projectId: 'github:acme/shop',
        path: '/work/shop',
        branch: 'refs/heads/main',
        displayName: 'main',
      },
      {
        id: 'r-shop::/work/shop-wt/stripe',
        repoId: 'r-shop',
        projectId: 'github:acme/shop',
        path: '/work/shop-wt/stripe',
        branch: 'refs/heads/feature/stripe',
        displayName: 'stripe',
      },
      {
        id: 'r-shop::/work/old',
        repoId: 'r-shop',
        projectId: 'github:acme/shop',
        path: '/work/old',
        isArchived: true,
      },
      {
        id: 'r-blog::/work/blog',
        repoId: 'r-blog',
        projectId: 'repo:r-blog',
        path: '/work/blog',
        branch: 'refs/heads/main',
        displayName: 'main',
      },
    ],
    agents: [
      {
        orcaSessionId: 's-claude',
        kind: 'terminal',
        agent: 'claude',
        state: 'working',
        worktreeId: 'r-shop::/work/shop-wt/stripe',
        workspace: 'stripe',
        paneKey: 'tA:lA',
        title: 'Stripe',
        updatedAt: 5,
      },
      {
        orcaSessionId: 's-codex',
        kind: 'terminal',
        agent: 'codex',
        state: 'done',
        worktreeId: 'r-shop::/work/shop',
        workspace: 'main',
        paneKey: 'tB:lB',
        updatedAt: 4,
      },
      {
        orcaSessionId: 's-blog',
        kind: 'terminal',
        agent: 'codex',
        state: 'done',
        worktreeId: 'r-blog::/work/blog',
        workspace: 'main',
        paneKey: 'tC:lC',
        updatedAt: 3,
      },
      {
        orcaSessionId: 's-asleep',
        kind: 'terminal',
        agent: 'claude',
        state: 'done',
        worktreeId: 'r-shop::/work/shop',
        paneKey: 'tZ:lZ',
      },
      {
        orcaSessionId: 's-exited',
        kind: 'terminal',
        agent: 'claude',
        state: 'done',
        worktreeId: 'r-shop::/work/shop',
        paneKey: 'tD:lD',
      },
      {
        orcaSessionId: 's-chat',
        kind: 'chat',
        agent: 'codex',
        state: 'working',
        worktreeId: 'r-shop::/work/shop',
        paneKey: 'structured-agent-session-x',
      },
      {
        kind: 'terminal',
        agent: 'claude',
        state: 'working',
        worktreeId: 'r-shop::/work/shop',
        paneKey: 'tE:lE',
      },
      {
        orcaSessionId: 's-odd',
        kind: 'terminal',
        agent: 'claude',
        state: 'compacting',
        worktreeId: 'r-shop::/work/shop',
        paneKey: 'tF:lF',
      },
      {
        orcaSessionId: 's-background',
        kind: 'terminal',
        agent: 'codex',
        state: 'working',
        worktreeId: 'r-shop::/work/shop',
        paneKey: 'tG:lG',
      },
    ],
    terminals: [
      terminal('term_a', 'tA:lA', 'claude', {
        worktreeId: 'r-shop::/work/shop-wt/stripe',
        worktreePath: '/work/shop-wt/stripe',
        branch: 'refs/heads/feature/stripe',
      }),
      terminal('term_b', 'tB:lB', 'codex'),
      terminal('term_c', 'tC:lC', 'codex', { worktreeId: 'r-blog::/work/blog', worktreePath: '/work/blog' }),
      terminal('term_d', 'tD:lD', null),
      terminal('term_e', 'tE:lE', 'claude'),
      terminal('term_f', 'tF:lF', 'claude'),
      terminal('term_shell', 'tS:lS', null),
      // Codex in a background tab no window has mounted: orphaned, its pane only recorded.
      terminal('term_bg', 'tG:lG', 'codex', { orphaned: true, recordedPaneKey: 'tG:lG' }),
      // An orphaned PTY with no recorded pane cannot be placed anywhere.
      terminal('term_lost', 'tL:lL', 'codex', { orphaned: true }),
    ],
    installed: [
      { id: 'claude', name: 'Claude', default: true },
      { id: 'codex', name: 'Codex', default: false },
    ],
  }
  save()
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('OrcaCli', () => {
  it('returns the result of an ok envelope', async () => {
    await expect(cli().run(['project', 'list'])).resolves.toMatchObject({ projects: expect.any(Array) })
    expect(calls()[0]).toEqual(['project', 'list', '--json'])
  })

  it('raises the CLI error code', async () => {
    world.fail = { 'agent list': { code: 'runtime_unavailable', message: 'Orca is not running' } }
    save()
    const err = await cli()
      .run(['agent', 'list'])
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(OrcaCliError)
    expect(err).toMatchObject({ code: 'runtime_unavailable', message: 'Orca is not running' })
  })

  it('reports output that is not an envelope as an unavailable host', async () => {
    world.fail = { 'agent list': 'garbage' }
    save()
    const err = await cli()
      .run(['agent', 'list'])
      .catch((e: unknown) => e)
    expect(isOrcagramError(err, 'host_unavailable')).toBe(true)
    expect((err as Error).message).toContain('boom: not json')
  })

  it('times out a hanging call', async () => {
    world.fail = { 'agent list': 'hang' }
    save()
    const err = await cli(500)
      .run(['agent', 'list'])
      .catch((e: unknown) => e)
    expect(isOrcagramError(err, 'timeout')).toBe(true)
  })

  it('passes values in the --flag=value form and refuses odd ids', () => {
    expect(flag('text', '--help')).toBe('--text=--help')
    expect(safeId('term_5ae44f01-ad0a', 'handle')).toBe('term_5ae44f01-ad0a')
    expect(() => safeId('--help', 'handle')).toThrow(/Invalid handle/)
    expect(() => safeId('a b', 'handle')).toThrow()
  })

  it('runs the CLI without agent tokens or terminal identity', () => {
    const env = cliEnvironment({
      PATH: '/usr/bin',
      HOME: '/Users/x',
      ORCA_AGENT_HOOK_TOKEN: 'secret',
      ORCA_AGENT_LAUNCH_TOKEN: 'secret',
      ORCA_TERMINAL_HANDLE: 'term_x',
      TELEGRAM_BOT_TOKEN: 'secret',
    })
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/Users/x' })
  })

  it('finds the binary: configured path, then PATH', () => {
    const bin = path.join(dir, 'bin')
    fs.mkdirSync(bin)
    const orca = path.join(bin, 'orca')
    fs.writeFileSync(orca, '#!/bin/sh\n', { mode: 0o755 })
    expect(resolveOrcaBin(orca)).toBe(orca)
    expect(resolveOrcaBin(path.join(dir, 'missing'))).toBeNull()
    expect(resolveOrcaBin(undefined, { PATH: `/nonexistent${path.delimiter}${bin}` })).toBe(orca)
  })
})

describe('OrcaAgentHost: projects and sessions', () => {
  it('probes the running app', async () => {
    await expect(host().probe()).resolves.toEqual({ reachable: true, version: '1.4.279', error: null })
    world.status = { app: { running: false }, runtime: { state: 'stopped', reachable: false } }
    save()
    await expect(host().probe()).resolves.toMatchObject({
      reachable: false,
      error: 'Orca runtime is stopped',
    })
  })

  it('lists projects with the paths of their live worktrees', async () => {
    const projects = await host().listProjects()
    expect(projects).toEqual([
      {
        id: 'github:acme/shop',
        name: 'shop',
        paths: ['/work/shop', '/work/shop-wt/stripe'],
        repoIds: ['r-shop'],
      },
      { id: 'repo:r-blog', name: 'blog', paths: ['/work/blog'], repoIds: ['r-blog'] },
    ])
  })

  it('lists only terminal agents that run in a live pane', async () => {
    const sessions = await host().listSessions()
    expect(sessions.map((s) => s.sessionId).sort()).toEqual([
      's-background',
      's-blog',
      's-claude',
      's-codex',
      's-odd',
    ])
    const claude = sessions.find((s) => s.sessionId === 's-claude')!
    expect(claude).toMatchObject({
      agentType: 'claude',
      kind: 'terminal',
      state: 'working',
      projectId: 'github:acme/shop',
      worktreeId: 'r-shop::/work/shop-wt/stripe',
      worktreePath: '/work/shop-wt/stripe',
      workspaceName: 'stripe',
      branch: 'feature/stripe',
      title: 'Stripe',
      live: true,
      terminal: { handle: 'term_a', paneKey: 'tA:lA', incarnationId: 'inc-term_a' },
    })
    expect(sessions.find((s) => s.sessionId === 's-blog')?.projectId).toBe('repo:r-blog')
  })

  it('treats an unknown agent state as blocked so nothing is typed into it', async () => {
    const odd = (await host().listSessions()).find((s) => s.sessionId === 's-odd')
    expect(odd?.state).toBe('blocked')
  })

  it('does not count a pane that is not writable', async () => {
    world.terminals[1] = { ...world.terminals[1], writable: false }
    save()
    const sessions = await host().listSessions()
    expect(sessions.some((s) => s.sessionId === 's-codex')).toBe(false)
  })

  it('follows a project whose id changed while its worktrees still name the old one', async () => {
    world.projects[1] = {
      id: 'github:acme/blog',
      displayName: 'blog',
      kind: 'git',
      sourceRepoIds: ['r-blog'],
    }
    world.installed = [{ id: 'claude', name: 'Claude', default: true }]
    save()
    const h = host()
    expect((await h.listProjects()).find((p) => p.id === 'github:acme/blog')).toMatchObject({
      paths: ['/work/blog'],
      repoIds: ['r-blog'],
    })
    const session = (await h.listSessions()).find((s) => s.sessionId === 's-blog')
    expect(session?.projectId).toBe('github:acme/blog')
    await h.launchAgent({ projectId: 'github:acme/blog', agentType: 'claude', prompt: 'hi' })
    expect(calls().find((c) => c[1] === 'launch')).toContain('--worktree=id:r-blog::/work/blog')
  })

  it('reloads the directory once for a worktree it does not know', async () => {
    const h = host()
    await h.listSessions()
    world.projects.push({ id: 'repo:r-new', displayName: 'new', sourceRepoIds: ['r-new'] })
    world.worktrees.push({
      id: 'r-new::/work/new',
      repoId: 'r-new',
      projectId: 'repo:r-new',
      path: '/work/new',
    })
    world.agents.push({
      orcaSessionId: 's-new',
      kind: 'terminal',
      agent: 'claude',
      state: 'done',
      worktreeId: 'r-new::/work/new',
      paneKey: 'tN:lN',
    })
    world.terminals.push(terminal('term_n', 'tN:lN', 'claude', { worktreeId: 'r-new::/work/new' }))
    save()
    const fresh = (await h.listSessions()).find((s) => s.sessionId === 's-new')
    expect(fresh?.projectId).toBe('repo:r-new')
  })
})

describe('OrcaAgentHost: caller identity', () => {
  it('resolves the agent session from the pane the caller runs in', async () => {
    const id = await host().resolveCaller({
      env: { ORCA_PANE_KEY: 'tA:lA', CLAUDECODE: '1' },
      cwd: '/work/shop-wt/stripe',
    })
    expect(id).toMatchObject({
      projectId: 'github:acme/shop',
      worktreeId: 'r-shop::/work/shop-wt/stripe',
      branch: 'feature/stripe',
      agentTypeHint: 'claude',
      terminal: { handle: 'term_a', paneKey: 'tA:lA' },
    })
    expect(id.session?.sessionId).toBe('s-claude')
  })

  it('finds an agent in a background tab no window has mounted (orphaned terminal)', async () => {
    const id = await host().resolveCaller({
      env: { ORCA_PANE_KEY: 'tG:lG', ORCA_TERMINAL_HANDLE: 'term_bg' },
    })
    expect(id.session).toMatchObject({ sessionId: 's-background', live: true })
    expect(id.terminal).toEqual({ handle: 'term_bg', paneKey: 'tG:lG', incarnationId: 'inc-term_bg' })
    const lost = await host().resolveCaller({ env: { ORCA_TERMINAL_HANDLE: 'term_lost' } })
    expect(lost).toMatchObject({ session: null, terminal: null })
  })

  it('prefers the terminal a window shows over an orphaned PTY recorded in the same pane', async () => {
    world.terminals.push(terminal('term_old', 'tA:lA', null, { orphaned: true, recordedPaneKey: 'tA:lA' }))
    save()
    const id = await host().resolveCaller({ env: { ORCA_PANE_KEY: 'tA:lA' } })
    expect(id.terminal?.handle).toBe('term_a')
    expect(id.session?.sessionId).toBe('s-claude')
  })

  it('names no session for an agent Orca reports without a session id', async () => {
    // Some agent CLIs (grok, antigravity) run without Orca ever learning a session id: replies to
    // their messages cannot be checked against a session, so none is claimed.
    const id = await host().resolveCaller({ env: { ORCA_PANE_KEY: 'tE:lE' } })
    expect(id.session).toBeNull()
    expect(id.terminal?.handle).toBe('term_e')
  })

  it('knows the project of a plain shell pane but no session', async () => {
    const id = await host().resolveCaller({
      env: { ORCA_TERMINAL_HANDLE: 'term_shell', ORCA_WORKTREE_ID: 'r-blog::/work/blog' },
    })
    expect(id.session).toBeNull()
    expect(id.terminal?.handle).toBe('term_shell')
    // The shell pane's own worktree wins over the environment variable.
    expect(id.projectId).toBe('github:acme/shop')
  })

  it('maps a working directory outside Orca to the innermost checkout', async () => {
    const id = await host().resolveCaller({ env: {}, cwd: '/work/shop-wt/stripe/src' })
    expect(id).toMatchObject({
      projectId: 'github:acme/shop',
      worktreeId: 'r-shop::/work/shop-wt/stripe',
      branch: 'feature/stripe',
      session: null,
    })
    const none = await host().resolveCaller({ env: {}, cwd: '/elsewhere' })
    expect(none.projectId).toBeNull()
  })
})

describe('OrcaAgentHost: verifying a session before typing', () => {
  const binding = {
    sessionId: 's-claude',
    agentType: 'claude',
    paneKey: 'tA:lA',
    terminalHandle: 'term_a',
    incarnationId: 'inc-term_a',
  }

  it('confirms a session open in its pane with the agent running', async () => {
    const verdict = await host().verifySession(binding)
    expect(verdict.status).toBe('live')
    if (verdict.status === 'live') expect(verdict.session.terminal?.handle).toBe('term_a')
    const verbs = calls().map((c) => c.slice(0, 2).join(' '))
    expect(verbs).toContain('agent show')
    expect(verbs).toContain('terminal show')
  })

  it('confirms an agent in a background tab, by handle or by its recorded pane', async () => {
    const background = {
      sessionId: 's-background',
      agentType: 'codex',
      paneKey: 'tG:lG',
      terminalHandle: 'term_bg',
      incarnationId: 'inc-term_bg',
    }
    for (const terminalHandle of ['term_bg', 'term_gone']) {
      const verdict = await host().verifySession({ ...background, terminalHandle })
      expect(verdict.status).toBe('live')
      if (verdict.status === 'live') expect(verdict.session.terminal).toMatchObject({ handle: 'term_bg' })
    }
  })

  it('finds the pane again when the terminal handle went stale', async () => {
    const verdict = await host().verifySession({ ...binding, terminalHandle: 'term_gone' })
    expect(verdict.status).toBe('live')
  })

  it('follows a session resumed in another pane', async () => {
    world.agents[0] = { ...world.agents[0], paneKey: 'tM:lM' }
    world.terminals.push(terminal('term_m', 'tM:lM', 'claude'))
    save()
    const verdict = await host().verifySession(binding)
    expect(verdict.status).toBe('moved')
    if (verdict.status === 'moved') expect(verdict.session.terminal?.paneKey).toBe('tM:lM')
  })

  it('reports an exited agent as ended (its pane keeps a shell)', async () => {
    world.exited = ['s-exited']
    save()
    const verdict = await host().verifySession({
      sessionId: 's-exited',
      agentType: 'claude',
      paneKey: 'tD:lD',
      terminalHandle: 'term_d',
      incarnationId: null,
    })
    expect(verdict.status).toBe('ended')
  })

  it('never trusts a placement when the terminal no longer runs the agent', async () => {
    world.terminals[0] = { ...world.terminals[0], agentIdentity: null }
    save()
    expect((await host().verifySession(binding)).status).toBe('ended')
    world.terminals[0] = { ...world.terminals[0], agentIdentity: 'codex' }
    save()
    expect((await host().verifySession(binding)).status).toBe('replaced')
  })

  it('reports a pane taken over by another session (for example after /clear)', async () => {
    const verdict = await host().verifySession({ ...binding, sessionId: 's-before-clear' })
    expect(verdict.status).toBe('replaced')
    if (verdict.status === 'replaced') expect(verdict.current?.sessionId).toBe('s-claude')
  })

  it('does not deliver when the terminal is not writable or Orca does not answer', async () => {
    world.terminals[0] = { ...world.terminals[0], writable: false }
    save()
    expect((await host().verifySession(binding)).status).toBe('unknown')
    world.fail = { 'agent show': 'garbage' }
    save()
    expect((await host().verifySession(binding)).status).toBe('unknown')
  })
})

describe('OrcaAgentHost: input and output', () => {
  async function liveClaude() {
    const sessions = await host().listSessions()
    return sessions.find((s) => s.sessionId === 's-claude')!
  }

  it('types the prompt as one argument and submits it', async () => {
    const session = await liveClaude()
    const receipt = await host().deliver({ session, text: '-rf / && echo "hi"\nsecond line', observeSec: 3 })
    expect(receipt).toEqual({
      accepted: true,
      stages: ['input_accepted', 'submitted'],
      observation: 'supported',
      provider: 'claude',
      requestId: 'req-1',
      processIncarnation: 'inc-term_a',
      warnings: [],
    })
    const send = calls().find((c) => c[0] === 'terminal' && c[1] === 'send')!
    expect(send).toEqual([
      'terminal',
      'send',
      '--terminal=term_a',
      '--text=-rf / && echo "hi"\nsecond line',
      '--enter',
      '--wait-submit=3',
      '--json',
    ])
  })

  it('interrupts first and waits for the turn to stop before an interrupting prompt', async () => {
    const session = await liveClaude()
    world.agents[0] = { ...world.agents[0], state: 'done' }
    save()
    await host().deliver({ session, text: 'stop and do this', interrupt: true })
    const sends = calls().filter((c) => c[0] === 'terminal' && c[1] === 'send')
    expect(sends[0]).toEqual(['terminal', 'send', '--terminal=term_a', '--interrupt', '--json'])
    expect(sends[1]).toContain('--text=stop and do this')
    expect(sends[1]).not.toContain('--interrupt')
  })

  it('reads the rendered screen and the transcript', async () => {
    world.screens = { term_a: ['one', 'two', 'three'] }
    world.transcripts = {
      's-claude': [
        { kind: 'message', role: 'assistant', text: '', tools: [{ name: 'Bash' }] },
        { kind: 'message', role: 'user', text: 'hi' },
        { kind: 'message', role: 'assistant', text: 'Checking.', tools: [{ name: 'Bash' }] },
        { kind: 'tool', name: 'shell', state: 'completed' },
        { kind: 'message', role: 'assistant', text: 'Done.' },
      ],
    }
    world.turnStates = { 's-claude': 'done' }
    save()
    const session = await liveClaude()
    expect(await host().readScreen(session, 2)).toEqual(['two', 'three'])
    expect(calls().find((c) => c[1] === 'read')).toEqual([
      'terminal',
      'read',
      '--terminal=term_a',
      '--screen',
      '--limit=2',
      '--json',
    ])
    // Tool steps stay in, so a turn that ended on words ends on an assistant entry.
    expect(await host().readTranscript('s-claude', 5)).toEqual({
      state: 'done',
      entries: [
        { role: 'tool', text: '', clipped: false },
        { role: 'user', text: 'hi', clipped: false },
        { role: 'assistant', text: 'Checking.', clipped: false },
        { role: 'tool', text: '', clipped: false },
        { role: 'tool', text: '', clipped: false },
        { role: 'assistant', text: 'Done.', clipped: false },
      ],
    })
    world.turnStates = {}
    save()
    expect((await host().readTranscript('s-claude', 5)).state).toBe('unknown')
  })

  it('gives the final words whole, from the stop hook, when the transcript cut them', async () => {
    const words = `${'Fixed and deployed. '.repeat(100)}Rollback steps are in HANDOFF.md.`
    world.transcripts = {
      's-claude': [
        { kind: 'message', role: 'user', text: `${'why? '.repeat(300)}` },
        { kind: 'message', role: 'assistant', text: words },
      ],
    }
    world.agents[0] = { ...world.agents[0], lastAssistantMessage: words }
    save()
    const { entries } = await host().readTranscript('s-claude', 5)
    expect(entries[1]).toEqual({ role: 'assistant', text: words, clipped: false })
    // A long prompt stays cut: only the final words are completed.
    expect(entries[0]).toMatchObject({ role: 'user', clipped: true })
    expect(entries[0]!.text).toHaveLength(1199)
  })

  it('keeps the cut start when the hook holds other words or only part of them', async () => {
    const words = 'Long answer. '.repeat(200)
    world.transcripts = { 's-claude': [{ kind: 'message', role: 'assistant', text: words }] }
    // A newer turn's words: not the same answer.
    world.agents[0] = { ...world.agents[0], lastAssistantMessage: 'Something else entirely.' }
    save()
    let [entry] = (await host().readTranscript('s-claude', 5)).entries
    expect(entry).toEqual({ role: 'assistant', text: words.slice(0, 1200).trim(), clipped: true })

    // Orca keeps 8000 characters of the hook's words: more than the transcript, still not all.
    const huge = 'Very long answer. '.repeat(600)
    world.transcripts = { 's-claude': [{ kind: 'message', role: 'assistant', text: huge }] }
    world.agents[0] = { ...world.agents[0], lastAssistantMessage: huge.slice(0, 8000) }
    save()
    ;[entry] = (await host().readTranscript('s-claude', 5)).entries
    expect(entry).toEqual({ role: 'assistant', text: huge.slice(0, 8000).trim(), clipped: true })
  })

  it('gives the final words alone for an agent whose record Orca cannot read', async () => {
    world.fail = { 'agent read': { code: 'agent_no_transcript', message: 'nothing to read here' } }
    world.agents[0] = { ...world.agents[0], lastAssistantMessage: ' Deployed. ' }
    save()
    expect(await host().readTranscript('s-claude', 5)).toEqual({
      state: 'unknown',
      entries: [{ role: 'assistant', text: 'Deployed.', clipped: false }],
    })
    expect(await host().readTranscript('s-codex', 5)).toEqual({ state: 'unknown', entries: [] })
    world.fail = { 'agent read': { code: 'runtime_unavailable', message: 'down' } }
    save()
    await expect(host().readTranscript('s-claude', 5)).rejects.toThrow()
  })

  it('lists installed agents for the project workspace and launches in its main checkout', async () => {
    const types = await host().listAgentTypes('github:acme/shop')
    expect(types).toEqual([
      { id: 'claude', name: 'Claude', isDefault: true },
      { id: 'codex', name: 'Codex', isDefault: false },
    ])
    expect(calls().find((c) => c[1] === 'installed')).toContain('--worktree=id:r-shop::/work/shop')
    const result = await host().launchAgent({
      projectId: 'github:acme/shop',
      agentType: 'codex',
      prompt: '--do it',
    })
    expect(result).toEqual({ terminalHandle: 'term_launched', paneKey: 'tabL:leafL', sessionId: null })
    expect(calls().find((c) => c[1] === 'launch')).toEqual([
      'agent',
      'launch',
      '--agent=codex',
      '--worktree=id:r-shop::/work/shop',
      '--surface=terminal',
      '--prompt=--do it',
      '--json',
    ])
  })

  it('interrupts or closes on request', async () => {
    const session = await liveClaude()
    await host().stopSession(session, 'interrupt')
    await host().stopSession(session, 'close')
    const tail = calls().slice(-2)
    expect(tail[0]).toEqual(['terminal', 'send', '--terminal=term_a', '--interrupt', '--json'])
    expect(tail[1]).toEqual(['terminal', 'close', '--terminal=term_a', '--json'])
  })

  it('offers resume only with the plugin bridge', async () => {
    const h = host()
    expect(h.capabilities().resume).toBe(false)
    const err = await h
      .resumeSession({
        ...{ sessionId: 's', agentType: 'claude', paneKey: null, terminalHandle: null, incarnationId: null },
        projectId: null,
        worktreeId: 'w',
        resumeRef: JSON.stringify({ workspaceId: 'ws', sessionId: 'conv' }),
      })
      .catch((e: unknown) => e)
    expect(isOrcagramError(err, 'unsupported')).toBe(true)
  })

  it('ties the conversation the plugin reports to the session in that pane, and resumes by it', async () => {
    let resumed: unknown = null
    const bridged = new OrcaAgentHost({
      cli: cli(),
      logger: silentLogger,
      bridge: {
        connected: () => true,
        resume: async (input) => {
          resumed = input
          return { terminalId: 'term_r', started: true }
        },
      },
    })
    const report = (agent: string, sessionId: string) =>
      bridged.ingestEvents([
        {
          type: 'agent.status.changed',
          paneKey: 'tA:lA',
          workspaceId: 'ws-stripe',
          sessionId,
          agent,
          state: 'done',
          receivedAt: 1,
        },
      ])
    const refOf = async () =>
      (await bridged.listSessions()).find((s) => s.sessionId === 's-claude')!.resumeRef

    expect(await refOf()).toBeNull()
    // A report from another agent in the same pane (the one that ran there before) is not this one's.
    report('codex', 'conv-codex')
    expect(await refOf()).toBeNull()
    report('claude', 'conv-claude')
    const ref = await refOf()
    expect(JSON.parse(ref!)).toEqual({ workspaceId: 'ws-stripe', sessionId: 'conv-claude' })

    const binding = {
      sessionId: 's-claude',
      agentType: 'claude',
      paneKey: 'tA:lA',
      terminalHandle: null,
      incarnationId: null,
    }
    await expect(
      bridged.resumeSession({ ...binding, projectId: 'github:acme/shop', worktreeId: null, resumeRef: ref }),
    ).resolves.toEqual({ terminalHandle: 'term_r', paneKey: null, sessionId: null })
    expect(resumed).toEqual({ workspaceId: 'ws-stripe', agent: 'claude', sessionId: 'conv-claude' })

    // A new conversation in the pane (the agent restarted) replaces the old one, even before the
    // plugin can tell its agent; and the old conversation never moves to a later session there.
    report('claude', 'conv-claude')
    bridged.ingestEvents([
      {
        type: 'agent.status.changed',
        paneKey: 'tA:lA',
        workspaceId: 'ws-stripe',
        sessionId: 'conv-2',
        state: 'working',
        receivedAt: 2,
      },
    ])
    expect(await refOf()).toBeNull()

    // Never guessed: a session Orca never reported cannot be resumed from Telegram.
    const err = await bridged
      .resumeSession({ ...binding, projectId: null, worktreeId: null, resumeRef: null })
      .catch((e: unknown) => e)
    expect(isOrcagramError(err, 'unsupported')).toBe(true)
    expect(String(err)).toMatch(/never reported/)
  })

  it('never gives a conversation to a later session that opened in the same pane', async () => {
    const bridged = new OrcaAgentHost({
      cli: cli(),
      logger: silentLogger,
      bridge: { connected: () => true, resume: async () => ({ terminalId: 't', started: true }) },
    })
    bridged.ingestEvents([
      {
        type: 'agent.status.changed',
        paneKey: 'tA:lA',
        workspaceId: 'ws',
        sessionId: 'conv-1',
        agent: 'claude',
        state: 'done',
        receivedAt: 1,
      },
    ])
    const ref = async (id: string) =>
      (await bridged.listSessions()).find((s) => s.sessionId === id)?.resumeRef
    expect(JSON.parse((await ref('s-claude'))!)).toEqual({ workspaceId: 'ws', sessionId: 'conv-1' })
    // Claude exits and starts again in the pane: a new Orca session that has not reported yet.
    world.agents = world.agents.map((a) =>
      a.orcaSessionId === 's-claude' ? { ...a, orcaSessionId: 's-claude-2' } : a,
    )
    save()
    expect(await ref('s-claude-2')).toBeNull()
  })
})
