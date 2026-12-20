import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ApiCall {
  method: string
  body: Record<string, unknown>
  multipart: boolean
  /** The request body as sent (for multipart uploads: the file's bytes included). */
  raw: string
  /** What the fake answered (set once the handler has run). */
  reply?: Reply
}

type Reply =
  { ok: true; result: unknown } | { ok: false; error_code: number; description: string; parameters?: object }
type Handler = (body: Record<string, unknown>, call: number) => Reply | Promise<Reply>
/** Answers a file download itself (for stalled or failing transfers). */
type FileHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void

/** A local stand-in for api.telegram.org: records calls and answers with canned replies. */
export class FakeBotApi {
  readonly calls: ApiCall[] = []
  readonly files = new Map<string, Buffer>()
  readonly fileHandlers = new Map<string, FileHandler>()
  private readonly handlers = new Map<string, Handler>()
  private readonly counts = new Map<string, number>()
  private server: http.Server | null = null
  private nextMessageId = 500
  url = ''

  constructor(readonly token = '123456:TEST-token-for-the-fake-bot-api-abcdef') {}

  on(method: string, handler: Handler): this {
    this.handlers.set(method, handler)
    return this
  }

  callsTo(method: string): ApiCall[] {
    return this.calls.filter((c) => c.method === method)
  }

  /** message_id the fake assigned to a sent message, once its reply is out. */
  static messageId(call: ApiCall): number | undefined {
    const result = call.reply?.ok ? (call.reply.result as { message_id?: number }) : undefined
    return result?.message_id
  }

  private defaultReply(method: string, body: Record<string, unknown>): Reply {
    switch (method) {
      case 'sendMessage':
      case 'sendPhoto':
      case 'sendDocument':
      case 'sendVideo':
        return {
          ok: true,
          result: {
            message_id: this.nextMessageId++,
            date: 1,
            chat: { id: body.chat_id, type: 'supergroup' },
          },
        }
      case 'createForumTopic':
        return {
          ok: true,
          result: { message_thread_id: this.nextMessageId++, name: body.name, icon_color: body.icon_color },
        }
      case 'getUpdates':
        return { ok: true, result: [] }
      default:
        return { ok: true, result: true }
    }
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', async () => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const fileMatch = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname)
        if (fileMatch) {
          const custom = fileMatch[1] === this.token ? this.fileHandlers.get(fileMatch[2]!) : undefined
          if (custom) {
            custom(req, res)
            return
          }
          const content = fileMatch[1] === this.token ? this.files.get(fileMatch[2]!) : undefined
          res.writeHead(content ? 200 : 404).end(content ?? 'not found')
          return
        }
        const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname)
        if (!m || m[1] !== this.token) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }))
          return
        }
        const method = m[2]!
        const raw = Buffer.concat(chunks).toString('utf8')
        const multipart = (req.headers['content-type'] ?? '').startsWith('multipart/')
        let body: Record<string, unknown> = {}
        if (!multipart && raw) body = JSON.parse(raw) as Record<string, unknown>
        if (multipart) {
          for (const part of raw.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)\r\n/g)) body[part[1]!] = part[2]
        }
        const call: ApiCall = { method, body, multipart, raw }
        this.calls.push(call)
        const n = (this.counts.get(method) ?? 0) + 1
        this.counts.set(method, n)
        const handler = this.handlers.get(method)
        const reply = handler ? await handler(body, n) : this.defaultReply(method, body)
        call.reply = reply
        res.writeHead(reply.ok ? 200 : reply.error_code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(reply))
      })
    })
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()))
  }
}
