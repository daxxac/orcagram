import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  type AskResult,
  type CallerContext,
  collectCallerContext,
  errorMessage,
  type LocalApiClient,
  NOTIFICATION_TYPES,
  ORCAGRAM_VERSION,
} from '@orcagram/shared'
import * as z from 'zod'

const INSTRUCTIONS = `Orcagram connects you to your human through their Telegram, on their phone.
- notify_user when something they should know happens: a task finished, a failure you cannot fix,
  a decision only they can make. Never stream progress or logs; one message per real event.
- ask_user when you are blocked on their decision. Their answer comes back from the tool (or from
  get_reply); if you stop waiting, it is typed into your terminal later instead.
- Replies they write to your messages in Telegram arrive in your terminal as a new prompt.`

/** Default blocking time of ask_user: below the shortest common MCP client tool timeout (60 s). */
const DEFAULT_WAIT_SEC = 45

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function ok(text: string, data: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text }], structuredContent: data }
}

function failure(err: unknown): ToolResult {
  return { content: [{ type: 'text', text: `Orcagram: ${errorMessage(err)}` }], isError: true }
}

function describeAnswer(r: AskResult): string {
  switch (r.status) {
    case 'answered':
      return `The user answered: ${r.answer?.text ?? ''}${
        r.answer?.files.length ? `\nAttached files: ${r.answer.files.join(', ')}` : ''
      }`
    case 'pending':
      return `No answer yet (question_id ${r.questionId}). Call get_reply with this id to wait again, or carry on: if you stop waiting, the answer is typed into your terminal when it arrives.`
    case 'expired':
      return 'The question expired without an answer.'
    case 'cancelled':
      return 'The question was cancelled.'
  }
}

function absolute(file: string, cwd: string): string {
  return path.isAbsolute(file) ? file : path.resolve(cwd, file)
}

export interface McpServerOptions {
  client: LocalApiClient
  /** Identity of the agent this server runs under (its environment and working directory). */
  caller?: CallerContext
}

function sentFile(file: string, deduplicated: boolean): string {
  const name = path.basename(file)
  return deduplicated
    ? `Not sent again: ${name} with the same content was sent a moment ago.`
    : `Sent ${name}.`
}

export function createMcpServer(options: McpServerOptions): McpServer {
  const { client } = options
  const caller = options.caller ?? collectCallerContext()
  const cwd = caller.cwd ?? process.cwd()
  const server = new McpServer(
    { name: 'orcagram', version: ORCAGRAM_VERSION },
    { instructions: INSTRUCTIONS },
  )

  server.registerTool(
    'notify_user',
    {
      title: 'Notify the user in Telegram',
      description:
        'Send the user a Telegram message in your project topic. Use it for events that matter (done, failed, needs a decision), never for progress streams. Markdown and code blocks work. Replies to it reach this session.',
      inputSchema: {
        message: z.string().min(1).describe('Markdown text of the message'),
        type: z
          .enum(NOTIFICATION_TYPES)
          .optional()
          .describe('success, error, warning, question, approval, progress or info'),
        title: z.string().max(200).optional(),
        priority: z.enum(['low', 'normal', 'high']).optional(),
        silent: z.boolean().optional().describe('Deliver without sound'),
        files: z.array(z.string()).max(10).optional().describe('Paths of files to attach'),
      },
    },
    async (args) => {
      try {
        const r = await client.notify({
          message: args.message,
          type: args.type,
          title: args.title,
          priority: args.priority,
          silent: args.silent,
          files: args.files?.map((f) => ({ path: absolute(f, cwd), kind: 'auto' as const })),
          caller,
        })
        const where = r.project ? `the ${r.project.name} topic` : 'General'
        const text = r.deduplicated
          ? 'Skipped: the same message was sent a moment ago.'
          : `Sent to ${where}.${r.routable ? ' Replies will reach this session.' : ''}${
              r.warnings.length ? ` Warnings: ${r.warnings.join('; ')}` : ''
            }`
        return ok(text, r)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'ask_user',
    {
      title: 'Ask the user and wait for the answer',
      description: `Ask the user a question in Telegram, optionally with answer buttons. Waits up to wait_seconds (default ${DEFAULT_WAIT_SEC}) and returns the answer; 0 returns at once with a question_id for get_reply. An answer you never collect is typed into your terminal.`,
      inputSchema: {
        question: z.string().min(1),
        options: z
          .array(z.object({ label: z.string().min(1).max(48), value: z.string().min(1) }))
          .max(10)
          .optional()
          .describe('Answer buttons: the label is shown, the value is returned'),
        title: z.string().max(200).optional(),
        type: z.enum(['question', 'approval']).optional(),
        wait_seconds: z.number().int().min(0).max(3600).optional(),
        expires_in_seconds: z.number().int().min(60).max(604_800).optional(),
      },
    },
    async (args, extra) => {
      try {
        const r = await client.ask(
          {
            question: args.question,
            options: args.options,
            title: args.title,
            type: args.type,
            waitSec: args.wait_seconds ?? DEFAULT_WAIT_SEC,
            expiresInSec: args.expires_in_seconds,
            caller,
          },
          extra.signal,
        )
        return ok(describeAnswer(r), r)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'get_reply',
    {
      title: 'Get the answer to an earlier question',
      description: `Returns the answer to an ask_user question, waiting up to wait_seconds (default ${DEFAULT_WAIT_SEC}).`,
      inputSchema: {
        question_id: z.string().min(1),
        wait_seconds: z.number().int().min(0).max(3600).optional(),
      },
    },
    async (args, extra) => {
      try {
        const r = await client.getReply(args.question_id, args.wait_seconds ?? DEFAULT_WAIT_SEC, extra.signal)
        return ok(describeAnswer(r), r)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'send_file',
    {
      title: 'Send a file to the user',
      description:
        'Send a file (log, report, archive, PDF) to the user in Telegram, up to 50 MB. The file must be ' +
        'inside your project or a temp folder; files that look like credentials (.env, keys) are refused.',
      inputSchema: {
        path: z.string().min(1),
        caption: z.string().max(1000).optional(),
      },
    },
    async (args) => {
      try {
        const r = await client.notify({
          type: 'info',
          message: args.caption ?? '',
          files: [{ path: absolute(args.path, cwd), kind: 'document' }],
          caller,
        })
        return ok(sentFile(args.path, r.deduplicated), r)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'send_screenshot',
    {
      title: 'Send an image to the user',
      description:
        'Send a screenshot or another image you saved (PNG, JPEG, WebP) so the user sees it inline in ' +
        'Telegram. Save it inside your project or a temp folder first.',
      inputSchema: {
        path: z.string().min(1).describe('Path of the image file'),
        caption: z.string().max(1000).optional(),
      },
    },
    async (args) => {
      try {
        const r = await client.notify({
          type: 'info',
          message: args.caption ?? '',
          files: [{ path: absolute(args.path, cwd), kind: 'photo' }],
          caller,
        })
        return ok(sentFile(args.path, r.deduplicated), r)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'get_connection_status',
    {
      title: 'Check the Telegram connection',
      description:
        'Whether Orcagram runs and reaches Telegram, and which project topic and session you are bound to.',
      inputSchema: {},
    },
    async () => {
      try {
        const [status, you] = await Promise.all([client.status(), client.whoami(caller)])
        const text = [
          `Daemon ${status.health.version}: ${status.health.configured ? 'configured' : 'not configured'}`,
          `Telegram: ${status.telegram.connected ? `@${status.telegram.botUsername} in ${status.telegram.chatTitle}` : 'not connected'} (polling ${status.telegram.polling})`,
          `Orca: ${status.host.reachable ? `reachable (${status.host.version})` : 'unreachable'}`,
          `You: ${you.projectName ?? 'no project'}${you.sessionId ? `, ${you.agentType} session ${you.sessionId}` : ', no agent session found (replies cannot reach you)'}`,
        ].join('\n')
        return ok(text, { status, you })
      } catch (err) {
        return failure(err)
      }
    },
  )

  return server
}

/** Serves MCP over stdio until the client disconnects (closes our stdin). */
export async function runStdioServer(options: McpServerOptions): Promise<void> {
  const server = createMcpServer(options)
  const transport = new StdioServerTransport()
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => resolve()
  })
  process.stdin.once('end', () => void server.close())
  await server.connect(transport)
  await closed
}
