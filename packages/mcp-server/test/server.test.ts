import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { type AskRequest, type LocalApiClient, type NotifyRequest, OrcagramError } from '@orcagram/shared'
import { describe, expect, it } from 'vitest'
import { createMcpServer } from '../src/server.js'

interface Calls {
  notify: NotifyRequest[]
  ask: Array<{ request: AskRequest; signal: AbortSignal | undefined }>
}

/** Stand-in for the daemon client: records requests and answers like the daemon would. */
function fakeClient(overrides: Partial<Record<keyof LocalApiClient, unknown>> = {}) {
  const calls: Calls = { notify: [], ask: [] }
  const client = {
    async notify(request: NotifyRequest) {
      calls.notify.push(request)
      return {
        notificationId: 'n1',
        deduplicated: false,
        messageIds: [10],
        project: { id: 'github:acme/shop', name: 'shop' },
        threadId: 7,
        link: 'https://t.me/c/1/7/10',
        routable: true,
        sessionId: 's1',
        warnings: [],
      }
    },
    async ask(request: AskRequest, signal?: AbortSignal) {
      calls.ask.push({ request, signal })
      return {
        questionId: 'q1',
        status: 'answered' as const,
        answer: { text: 'Postgres', source: 'reply' as const, at: '2026-12-20T10:00:00Z', files: [] },
        messageIds: [11],
        link: null,
      }
    },
    ...overrides,
  } as unknown as LocalApiClient
  return { client, calls }
}

async function connect(client: LocalApiClient) {
  const server = createMcpServer({
    client,
    caller: { env: { ORCA_PANE_KEY: 'tA:lA', CLAUDECODE: '1' }, cwd: '/work/shop' },
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const mcp = new Client({ name: 'test', version: '1.0.0' })
  await mcp.connect(clientSide)
  return mcp
}

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type: string; text?: string }>
  return content.map((c) => c.text ?? '').join('\n')
}

describe('Orcagram MCP server', () => {
  it('lists the six tools', async () => {
    const mcp = await connect(fakeClient().client)
    const { tools } = await mcp.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([
      'ask_user',
      'get_connection_status',
      'get_reply',
      'notify_user',
      'send_file',
      'send_screenshot',
    ])
  })

  it('notifies with the agent identity and absolute file paths', async () => {
    const { client, calls } = fakeClient()
    const mcp = await connect(client)
    const result = await mcp.callTool({
      name: 'notify_user',
      arguments: { message: 'Tests are green', type: 'success', files: ['report.html'] },
    })
    expect(text(result)).toBe('Sent to the shop topic. Replies will reach this session.')
    expect(calls.notify[0]).toMatchObject({
      message: 'Tests are green',
      type: 'success',
      files: [{ path: '/work/shop/report.html', kind: 'auto' }],
      caller: { env: { ORCA_PANE_KEY: 'tA:lA' } },
    })
  })

  it('asks with a bounded default wait and returns the answer', async () => {
    const { client, calls } = fakeClient()
    const mcp = await connect(client)
    const result = await mcp.callTool({
      name: 'ask_user',
      arguments: { question: 'Which DB?', options: [{ label: 'Postgres', value: 'pg' }] },
    })
    expect(text(result)).toBe('The user answered: Postgres')
    expect(calls.ask[0]!.request).toMatchObject({ question: 'Which DB?', waitSec: 45 })
    expect(calls.ask[0]!.signal).toBeInstanceOf(AbortSignal)
  })

  it('stops waiting when the agent cancels the call', async () => {
    let seen: AbortSignal | undefined
    const { client } = fakeClient({
      ask: (_request: AskRequest, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          seen = signal
          signal?.addEventListener('abort', () => reject(new OrcagramError('timeout', 'Request aborted')))
        }),
    })
    const mcp = await connect(client)
    const controller = new AbortController()
    const call = mcp.callTool(
      { name: 'ask_user', arguments: { question: 'Deploy?', wait_seconds: 600 } },
      undefined,
      {
        signal: controller.signal,
      },
    )
    await expect.poll(() => seen).toBeDefined()
    controller.abort()
    await expect(call).rejects.toThrow()
    await expect.poll(() => seen?.aborted).toBe(true)
  })

  it('reports a stopped daemon as a tool error, not a crash', async () => {
    const { client } = fakeClient({
      notify: async () => {
        throw new OrcagramError(
          'daemon_unreachable',
          'The Orcagram daemon is not running. Start it with `orcagram start`.',
        )
      },
    })
    const mcp = await connect(client)
    const result = await mcp.callTool({ name: 'notify_user', arguments: { message: 'hi' } })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('orcagram start')
  })
})
