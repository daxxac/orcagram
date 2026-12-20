import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLogger, MemorySink } from '@orcagram/shared'
import { Engine, MemoryStore, type OrcagramConfigInput, parseConfig } from '../src/index.js'
import type { Store } from '../src/ports/store.js'
import type { Transcriber } from '../src/ports/transcriber.js'
import { MockAgentHost, MockMessenger } from '../src/testing/index.js'

export class FakeClock {
  t = Date.parse('2026-12-20T10:00:00Z')
  now(): number {
    return this.t
  }
  advance(ms: number): void {
    this.t += ms
  }
}

export interface Harness {
  host: MockAgentHost
  messenger: MockMessenger
  store: Store
  clock: FakeClock
  engine: Engine
  logs: MemorySink
  /** Orcagram's own folder (`paths.home`); the inbox is inside it. */
  home: string
  inboxDir: string
  /** Delivers a user update and waits until it is fully handled. */
  send(event: Parameters<Engine['dispatch']>[0]): Promise<void>
  threadOf(projectId: string): number
  /** A fresh engine over the same store, host and messenger (a daemon restart). */
  restart(): Harness
}

type Overrides = Partial<Omit<OrcagramConfigInput, 'telegram'>>

interface Shared {
  host: MockAgentHost
  messenger: MockMessenger
  store: Store
  clock: FakeClock
  transcriber: Transcriber
}

export function createHarness(overrides: Overrides = {}, shared: Partial<Shared> = {}): Harness {
  const host = shared.host ?? new MockAgentHost()
  const messenger = shared.messenger ?? new MockMessenger()
  const store = shared.store ?? new MemoryStore()
  const clock = shared.clock ?? new FakeClock()
  const logs = new MemorySink()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-test-'))
  const inboxDir = path.join(home, 'inbox')
  const config = parseConfig({
    locale: 'en',
    telegram: { chatId: messenger.chatId, ownerIds: [messenger.ownerId] },
    dashboard: { enabled: false },
    ...overrides,
  })
  const engine = new Engine({
    host,
    messenger,
    store,
    config,
    clock,
    logger: createLogger({ level: 'debug', sinks: [logs] }),
    orcagramHome: home,
    inboxDir,
    transcriber: shared.transcriber ?? null,
  })
  const harness: Harness = {
    host,
    messenger,
    store,
    clock,
    engine,
    logs,
    home,
    inboxDir,
    async send(event) {
      engine.dispatch(event)
      await engine.settle()
    },
    threadOf(projectId) {
      const threadId = store.getProject(projectId)?.threadId
      if (threadId == null) throw new Error(`no topic for ${projectId}`)
      return threadId
    },
    restart() {
      return createHarness(overrides, { ...shared, host, messenger, store, clock })
    },
  }
  return harness
}

/** Two projects as in the acceptance criteria: Claude + Codex in one, Codex in the other. */
export async function twoProjects(h: Harness) {
  h.host.addProject('github:acme/shop', 'shop')
  h.host.addProject('github:acme/blog', 'blog')
  const claude = h.host.addSession({
    agentType: 'claude',
    projectId: 'github:acme/shop',
    branch: 'feature/stripe',
  })
  const codex1 = h.host.addSession({ agentType: 'codex', projectId: 'github:acme/shop', branch: 'main' })
  const codex2 = h.host.addSession({ agentType: 'codex', projectId: 'github:acme/blog', branch: 'main' })
  await h.engine.sync()
  await h.engine.tick()
  return { claude, codex1, codex2 }
}

export function callerOf(session: { terminal: { paneKey: string } | null }) {
  return { env: { ORCA_PANE_KEY: session.terminal!.paneKey, TERM_PROGRAM: 'Orca' }, cwd: '/work' }
}

/**
 * The body of a fake GitHub token (`ghp_${FAKE_TOKEN_BODY}`): tests assemble it so no file holds a
 * whole token, which secret scanners would take for a leaked credential.
 */
export const FAKE_TOKEN_BODY = 'abcdefghijklmnopqrstuvwxyz0123456789'
