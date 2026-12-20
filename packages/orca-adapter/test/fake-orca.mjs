#!/usr/bin/env node
// A stand-in for the `orca` CLI in tests. It answers from a JSON world file (FAKE_ORCA_STATE) with
// the envelopes Orca 1.4 prints, and appends every invocation to `<world>.log` (JSON lines).
import fs from 'node:fs'

const statePath = process.env.FAKE_ORCA_STATE
const world = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const argv = process.argv.slice(2)
fs.appendFileSync(`${statePath}.log`, `${JSON.stringify(argv)}\n`)

const positional = []
const flags = {}
for (const a of argv) {
  if (a.startsWith('--')) {
    const eq = a.indexOf('=')
    if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1)
    else flags[a.slice(2)] = true
  } else positional.push(a)
}

// Each reply ends the fake by running out of work, never by process.exit(): stdout to a pipe is
// asynchronous on macOS, and exiting at once would cut a long reply the reader has not drained yet.
function ok(result) {
  process.stdout.write(JSON.stringify({ id: 'x', ok: true, result, _meta: { runtimeId: 'fake' } }))
  process.exitCode = 0
}
function fail(code, message = code) {
  process.stdout.write(JSON.stringify({ id: 'x', ok: false, error: { code, message } }))
  process.exitCode = 1
}

const command = positional.slice(0, 2).join(' ')
const forced = world.fail?.[command]
if (forced === 'garbage') {
  process.stderr.write('boom: not json\n')
  process.exitCode = 3
} else if (forced === 'hang') setTimeout(() => ok({}), 60_000)
else if (forced) fail(forced.code, forced.message)
else run()

function sessionIdArg() {
  const raw = positional[2] ?? ''
  return raw.startsWith('orca_session_id:') ? raw.slice('orca_session_id:'.length) : raw
}

function run() {
  const terminals = world.terminals ?? []
  const agents = world.agents ?? []
  switch (command) {
    case 'status':
      return ok(
        world.status ?? {
          app: { running: true },
          runtime: { state: 'ready', reachable: true, appVersion: '1.4.279' },
        },
      )
    case 'project list':
      return ok({ projects: world.projects ?? [] })
    case 'worktree list':
      return ok({ worktrees: world.worktrees ?? [], truncated: false })
    case 'agent list':
      return ok({ agents, truncated: false })
    case 'terminal list':
      // Like Orca: an orphaned PTY is listed under `pty:<ptyId>`, its pane in recordedPaneKey.
      return ok({
        terminals: terminals.map((t) =>
          t.orphaned ? { ...t, tabId: `pty:${t.handle}`, leafId: `pty:${t.handle}` } : t,
        ),
        truncated: false,
      })
    case 'agent show': {
      const id = sessionIdArg()
      const rows = agents.filter((a) => a.orcaSessionId === id)
      if (rows.length === 0 && !(world.exited ?? []).includes(id))
        return fail('agent_unknown', `No agent orca_session_id:${id}`)
      const places = (world.exited ?? []).includes(id) ? [] : rows
      return ok({ orcaSessionId: id, kind: 'terminal', places })
    }
    case 'terminal show': {
      const t = terminals.find((x) => x.handle === flags.terminal)
      return t ? ok({ terminal: t }) : fail('terminal_handle_stale')
    }
    case 'terminal send': {
      const t = terminals.find((x) => x.handle === flags.terminal)
      if (!t) return fail('terminal_handle_stale')
      if (flags.interrupt === true && flags.text === undefined)
        return ok({ send: { handle: t.handle, accepted: true, bytesWritten: 1 } })
      return ok({
        send: {
          handle: t.handle,
          accepted: true,
          bytesWritten: String(flags.text ?? '').length + 1,
          prompt: {
            requestId: 'req-1',
            stages: t.agentIdentity ? ['input_accepted', 'submitted'] : ['input_accepted'],
            provider: t.agentIdentity ?? 'unsupported',
            observation: t.agentIdentity ? 'observed' : 'unsupported',
            processIncarnation: t.incarnationId,
          },
        },
        mutation: { requestId: 'req-1', replayed: false },
        warnings: t.agentIdentity ? [] : ['input was accepted, but this provider cannot report delivery.'],
      })
    }
    case 'terminal read': {
      const lines = world.screens?.[flags.terminal] ?? []
      const limit = Number(flags.limit ?? 20)
      return ok({
        terminal: { handle: flags.terminal, status: 'running', tail: lines.slice(-limit), source: 'screen' },
      })
    }
    case 'terminal close':
      return ok({ closed: true })
    case 'agent read':
      // Like Orca 1.4: each text is served up to 1200 characters, and a cut one is marked.
      return ok({
        orcaSessionId: sessionIdArg(),
        ...(world.turnStates?.[sessionIdArg()] ? { state: world.turnStates[sessionIdArg()] } : {}),
        entries: (world.transcripts?.[sessionIdArg()] ?? []).map((e) =>
          typeof e.text === 'string' && e.text.length > 1200
            ? { ...e, text: `${e.text.slice(0, 1200)}\n… (truncated)` }
            : e,
        ),
      })
    case 'agent installed':
      return ok({ agents: world.installed ?? [] })
    case 'agent launch':
      return ok({
        outcome: { kind: 'terminal', handle: 'term_launched', paneKey: 'tabL:leafL' },
        worktreeId: String(flags.worktree ?? '').replace(/^id:/, ''),
        receipt: { detail: 'Started a terminal agent, as requested.' },
        operationId: 'op-1',
      })
    default:
      return fail('unknown_command', `fake orca does not know: ${command}`)
  }
}
