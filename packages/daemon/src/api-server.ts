import { timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import {
  ensureSocketDir,
  errorMessage,
  isOrcagramError,
  type Logger,
  OrcagramError,
  redactSecrets,
} from '@orcagram/shared'

/**
 * The daemon's local HTTP API (v1). Two listeners share one router:
 * - a Unix domain socket (mode 0600) in a directory that must be the user's own, mode 0700, and
 *   not a symbolic link (see `ensureSocketDir`): file permissions are the authentication;
 * - optionally 127.0.0.1:<port> for clients that only speak TCP, with a bearer token, a Host check
 *   against DNS rebinding, and browsers turned away (any `Origin` header is refused).
 */

const MAX_BODY_BYTES = 1024 * 1024

export interface RequestContext {
  params: Record<string, string>
  query: URLSearchParams
  body: unknown
  /** Aborts when the client goes away before the response is written. */
  signal: AbortSignal
  transport: 'socket' | 'tcp'
  /**
   * Tells `listener` whether the handler's result reached the client: `true` once the success
   * response was handed to the operating system, `false` when the connection closed first or an
   * error response went out instead. Called once; at once if that is already known.
   */
  onResponse(listener: (delivered: boolean) => void): void
}

export interface Route {
  method: 'GET' | 'POST'
  /** Path with `:name` segments, e.g. `/v1/questions/:id/cancel`. */
  path: string
  handler(ctx: RequestContext): unknown
}

interface CompiledRoute extends Route {
  regex: RegExp
  names: string[]
}

function compile(route: Route): CompiledRoute {
  const names: string[] = []
  const pattern = route.path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        names.push(segment.slice(1))
        return '([^/]+)'
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')
  return { ...route, regex: new RegExp(`^${pattern}$`), names }
}

export interface ApiServerOptions {
  routes: Route[]
  logger: Logger
  socketPath: string | null
  tcp: { port: number; token: string } | null
}

export interface ApiServerInfo {
  socketPath: string | null
  tcpPort: number | null
  tcpError: string | null
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? '')
  if (!match) return false
  const given = Buffer.from(match[1]!.trim())
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** A `:name` path segment, percent-decoded; malformed escapes are the client's mistake (400). */
function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch (err) {
    if (err instanceof URIError)
      throw new OrcagramError('invalid_request', `Malformed percent-encoding in the path: ${segment}`)
    throw err
  }
}

export class ApiServer {
  private readonly routes: CompiledRoute[]
  private readonly servers: http.Server[] = []
  private readonly sockets = new Set<import('node:net').Socket>()
  info: ApiServerInfo = { socketPath: null, tcpPort: null, tcpError: null }

  constructor(private readonly options: ApiServerOptions) {
    this.routes = options.routes.map(compile)
  }

  async start(): Promise<ApiServerInfo> {
    if (this.options.socketPath) await this.listenSocket(this.options.socketPath)
    if (this.options.tcp) {
      try {
        this.info.tcpPort = await this.listenTcp(this.options.tcp.port, this.options.tcp.token)
      } catch (err) {
        // The socket still serves every client that can reach it; TCP is an extra.
        this.info.tcpError = errorMessage(err)
        this.options.logger.warn('localhost API listener unavailable', { err })
      }
    }
    return this.info
  }

  private createServer(
    transport: 'socket' | 'tcp',
    check: (req: http.IncomingMessage) => OrcagramError | null,
  ) {
    const server = http.createServer((req, res) => {
      void this.handle(transport, check, req, res)
    })
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    server.headersTimeout = 15_000
    server.requestTimeout = 0 // long polls (ask_user, bridge) hold requests open on purpose
    this.servers.push(server)
    return server
  }

  private async listenSocket(socketPath: string): Promise<void> {
    ensureSocketDir(path.dirname(socketPath))
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath)
    const server = this.createServer('socket', (req) =>
      req.headers.origin ? new OrcagramError('forbidden', 'Browser requests are not accepted') : null,
    )
    const listening = new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.once('listening', () => {
        server.off('error', reject)
        resolve()
      })
    })
    // Create the socket file private from the first moment, then make that explicit. listen()
    // binds the socket synchronously, so the process-wide umask is restored before anything else
    // (another file written while waiting) could be created with it.
    const previous = process.umask(0o177)
    try {
      server.listen(socketPath)
    } finally {
      process.umask(previous)
    }
    await listening
    fs.chmodSync(socketPath, 0o600)
    this.info.socketPath = socketPath
  }

  private async listenTcp(port: number, token: string): Promise<number> {
    let boundPort = port
    const server = this.createServer('tcp', (req) => {
      if (req.headers.origin) return new OrcagramError('forbidden', 'Browser requests are not accepted')
      const host = (req.headers.host ?? '').toLowerCase()
      if (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`)
        return new OrcagramError('forbidden', 'Unexpected Host header')
      if (!tokenMatches(req.headers.authorization, token))
        return new OrcagramError('unauthorized', 'A valid bearer token is required')
      return null
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
        server.off('error', reject)
        resolve()
      })
    })
    boundPort = (server.address() as AddressInfo).port
    return boundPort
  }

  private async readBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) throw new OrcagramError('too_large', 'Request body is larger than 1 MiB')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
    if (type !== 'application/json')
      throw new OrcagramError('invalid_request', 'Send JSON (Content-Type: application/json)')
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw new OrcagramError('invalid_request', 'The request body is not valid JSON')
    }
  }

  private async handle(
    transport: 'socket' | 'tcp',
    check: (req: http.IncomingMessage) => OrcagramError | null,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const controller = new AbortController()
    const listeners: ((delivered: boolean) => void)[] = []
    let succeeded = false
    let delivered: boolean | null = null
    const settle = (value: boolean) => {
      if (delivered !== null) return
      delivered = value
      for (const listener of listeners.splice(0)) listener(value)
    }
    res.once('finish', () => settle(succeeded))
    res.on('close', () => {
      if (!res.writableFinished) controller.abort()
      settle(false)
    })
    const onResponse = (listener: (delivered: boolean) => void) => {
      if (delivered === null) listeners.push(listener)
      else listener(delivered)
    }
    const started = Date.now()
    let status = 200
    try {
      const denied = check(req)
      if (denied) throw denied
      const url = new URL(req.url ?? '/', 'http://orcagram.local')
      const method = (req.method ?? 'GET').toUpperCase()
      let pathMatched = false
      for (const route of this.routes) {
        const m = route.regex.exec(url.pathname)
        if (!m) continue
        pathMatched = true
        if (route.method !== method) continue
        const params: Record<string, string> = {}
        route.names.forEach((name, i) => {
          params[name] = decodePathSegment(m[i + 1]!)
        })
        const body = method === 'POST' ? await this.readBody(req) : undefined
        const result = await route.handler({
          params,
          query: url.searchParams,
          body,
          signal: controller.signal,
          transport,
          onResponse,
        })
        succeeded = true
        this.send(res, 200, { ok: true, result })
        return
      }
      throw pathMatched
        ? new OrcagramError('invalid_request', `Method ${method} is not allowed here`)
        : new OrcagramError('not_found', `No such endpoint: ${url.pathname}`)
    } catch (err) {
      succeeded = false
      const e = isOrcagramError(err) ? err : new OrcagramError('internal', redactSecrets(errorMessage(err)))
      status = e.httpStatus
      if (!isOrcagramError(err)) this.options.logger.error('API handler failed', { err, url: req.url })
      this.send(res, status, { ok: false, error: e.toJSON() })
    } finally {
      this.options.logger.debug('api', {
        transport,
        method: req.method,
        path: (req.url ?? '').split('?')[0],
        status,
        ms: Date.now() - started,
      })
    }
  }

  private send(res: http.ServerResponse, status: number, payload: unknown): void {
    if (res.headersSent || res.destroyed) return
    const body = Buffer.from(JSON.stringify(payload))
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(body)
  }

  async stop(): Promise<void> {
    // Stop accepting, then drop open connections (long polls would otherwise hold close() up).
    const closed = this.servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve())))
    for (const socket of this.sockets) socket.destroy()
    await Promise.all(closed)
    if (this.info.socketPath && fs.existsSync(this.info.socketPath)) fs.unlinkSync(this.info.socketPath)
  }
}
