import fs from 'node:fs'
import http from 'node:http'
import { OrcagramError } from './errors.js'
import { type OrcagramPaths, verifySocketOwner } from './paths.js'
import type {
  ApiEnvelope,
  AskRequest,
  AskResult,
  CallerContext,
  CallerIdentityInfo,
  Check,
  Health,
  NotifyRequest,
  NotifyResult,
  ProjectInfo,
  ProjectUpdate,
  SessionInfo,
  Status,
  SyncReport,
  WaitingItem,
} from './protocol.js'
import { isApiCompatible } from './version.js'

export type ClientEndpoint =
  { kind: 'socket'; socketPath: string } | { kind: 'tcp'; host: string; port: number; token: string }

export interface RequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

/** The daemon's TCP listener is bound to 127.0.0.1 only, so these are the names that reach it. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost'])

/**
 * `ORCAGRAM_API_URL` for the localhost listener. The bearer token travels in plain HTTP, so only a
 * loopback name with an explicit port is accepted: `http://127.0.0.1:<port>` or
 * `http://localhost:<port>`.
 */
export function parseLocalApiUrl(url: string): { host: string; port: number } {
  const refuse = (why: string) =>
    new OrcagramError(
      'invalid_request',
      `ORCAGRAM_API_URL ${why}: use http://127.0.0.1:<port> or http://localhost:<port>`,
    )
  if (!URL.canParse(url)) throw refuse('is not a URL')
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:') throw refuse(`uses ${parsed.protocol}`)
  const host = parsed.hostname
  if (!LOOPBACK_HOSTS.has(host))
    throw refuse(`points at ${host}, which is not the address the daemon listens on`)
  if (!parsed.port) throw refuse('has no port')
  if (parsed.username || parsed.password) throw refuse('must not carry credentials')
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) throw refuse('must not have a path or query')
  return { host, port: Number(parsed.port) }
}

/** Typed client for the daemon's local API. Used by the CLI, the MCP server and scripts. */
export class LocalApiClient {
  constructor(readonly endpoint: ClientEndpoint) {}

  static forPaths(paths: OrcagramPaths, env: NodeJS.ProcessEnv = process.env): LocalApiClient {
    const url = env.ORCAGRAM_API_URL?.trim()
    if (url) {
      const { host, port } = parseLocalApiUrl(url)
      let token = env.ORCAGRAM_API_TOKEN?.trim()
      if (!token && fs.existsSync(paths.apiTokenFile))
        token = fs.readFileSync(paths.apiTokenFile, 'utf8').trim()
      if (!token)
        throw new OrcagramError('unauthorized', 'ORCAGRAM_API_URL is set but no API token is available')
      return new LocalApiClient({ kind: 'tcp', host, port, token })
    }
    return new LocalApiClient({ kind: 'socket', socketPath: paths.socketPath })
  }

  request<T>(method: 'GET' | 'POST', path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'orcagram-client' }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(payload.length)
    }
    const base: http.RequestOptions =
      this.endpoint.kind === 'socket'
        ? { socketPath: this.endpoint.socketPath, host: 'localhost' }
        : { host: this.endpoint.host, port: this.endpoint.port }
    if (this.endpoint.kind === 'tcp') headers.authorization = `Bearer ${this.endpoint.token}`

    return new Promise<T>((resolve, reject) => {
      if (this.endpoint.kind === 'socket') verifySocketOwner(this.endpoint.socketPath)
      const req = http.request(
        { ...base, method, path, headers, timeout: options.timeoutMs ?? 30_000 },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed: ApiEnvelope<T>
            try {
              parsed = JSON.parse(text) as ApiEnvelope<T>
            } catch {
              reject(
                new OrcagramError('internal', `Unexpected response from daemon (HTTP ${res.statusCode})`),
              )
              return
            }
            if (parsed.ok) resolve(parsed.result)
            else
              reject(
                new OrcagramError(
                  (parsed.error.code as OrcagramError['code']) ?? 'internal',
                  parsed.error.message,
                  parsed.error.details,
                ),
              )
          })
          res.on('error', reject)
        },
      )
      req.on('timeout', () =>
        req.destroy(new OrcagramError('timeout', `Daemon did not answer ${method} ${path} in time`)),
      )
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err instanceof OrcagramError) reject(err)
        else if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'EACCES')
          reject(
            new OrcagramError(
              'daemon_unreachable',
              'The Orcagram daemon is not running. Start it with `orcagram start`.',
              {
                cause: err.code,
              },
            ),
          )
        else reject(err)
      })
      if (options.signal) {
        if (options.signal.aborted) req.destroy(new OrcagramError('timeout', 'Request aborted'))
        options.signal.addEventListener(
          'abort',
          () => req.destroy(new OrcagramError('timeout', 'Request aborted')),
          {
            once: true,
          },
        )
      }
      if (payload) req.write(payload)
      req.end()
    })
  }

  async health(options?: RequestOptions): Promise<Health> {
    const health = await this.request<Health>('GET', '/v1/health', undefined, {
      timeoutMs: 5_000,
      ...options,
    })
    if (!isApiCompatible(health.apiVersion)) {
      throw new OrcagramError(
        'incompatible_api',
        `The running daemon speaks local API v${health.apiVersion}; this client needs a compatible version. Restart it with \`orcagram restart\`.`,
      )
    }
    return health
  }

  status(): Promise<Status> {
    return this.request('GET', '/v1/status')
  }

  notify(request: NotifyRequest): Promise<NotifyResult> {
    return this.request('POST', '/v1/notify', request, { timeoutMs: 120_000 })
  }

  /** `signal` ends a blocking wait early; the answer then stays for the agent's terminal. */
  ask(request: AskRequest, signal?: AbortSignal): Promise<AskResult> {
    const waitSec = request.waitSec ?? 0
    return this.request('POST', '/v1/ask', request, { timeoutMs: (waitSec + 60) * 1000, signal })
  }

  getReply(questionId: string, waitSec = 0, signal?: AbortSignal): Promise<AskResult> {
    return this.request('GET', `/v1/questions/${encodeURIComponent(questionId)}?wait=${waitSec}`, undefined, {
      timeoutMs: (waitSec + 30) * 1000,
      signal,
    })
  }

  /** How the daemon attributes a caller: project, topic, agent session. */
  whoami(caller: CallerContext): Promise<CallerIdentityInfo> {
    return this.request('POST', '/v1/whoami', { caller })
  }

  reload(): Promise<Health> {
    return this.request('POST', '/v1/reload', {}, { timeoutMs: 60_000 })
  }

  cancelQuestion(questionId: string): Promise<AskResult> {
    return this.request('POST', `/v1/questions/${encodeURIComponent(questionId)}/cancel`, {})
  }

  sessions(): Promise<{ sessions: SessionInfo[] }> {
    return this.request('GET', '/v1/sessions')
  }

  projects(): Promise<{ projects: ProjectInfo[] }> {
    return this.request('GET', '/v1/projects')
  }

  updateProject(projectId: string, update: ProjectUpdate): Promise<ProjectInfo> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(projectId)}`, update)
  }

  sync(): Promise<SyncReport> {
    return this.request('POST', '/v1/sync', {}, { timeoutMs: 600_000 })
  }

  doctor(): Promise<{ checks: Check[] }> {
    return this.request('GET', '/v1/doctor', undefined, { timeoutMs: 60_000 })
  }

  waiting(): Promise<{ items: WaitingItem[] }> {
    return this.request('GET', '/v1/waiting')
  }

  shutdown(): Promise<{ stopping: boolean }> {
    return this.request('POST', '/v1/shutdown', {})
  }
}
