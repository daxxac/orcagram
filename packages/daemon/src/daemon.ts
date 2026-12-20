import fs from 'node:fs'
import { Engine, type OrcagramConfig, type Transcriber } from '@orcagram/core'
import { OrcaAgentHost, OrcaCli, resolveOrcaBin } from '@orcagram/orca-adapter'
import {
  BridgeCommandResultSchema,
  CallerContextSchema,
  type Check,
  ConsoleSink,
  collectCallerContext,
  createLogger,
  errorMessage,
  type Health,
  HostEventsRequestSchema,
  LOCAL_API_VERSION,
  type Logger,
  ORCAGRAM_VERSION,
  OrcagramError,
  type OrcagramPaths,
  RotatingFileSink,
  registerSecret,
  type Status,
} from '@orcagram/shared'
import {
  type BotInspection,
  createApi,
  inspectBot,
  type PollerState,
  registerCommands,
  TelegramMessenger,
  TelegramPoller,
} from '@orcagram/telegram-adapter'
import { ApiServer, type RequestContext, type Route } from './api-server.js'
import { BridgeQueue } from './bridge.js'
import { ensureApiToken, ensurePrivateDir, loadConfig } from './config-file.js'
import { InstanceLock } from './lock.js'
import { defaultSecretStore, type SecretStore } from './secrets.js'
import { SqliteStore } from './sqlite-store.js'
import { createTranscriber } from './voice.js'

export interface DaemonOptions {
  paths: OrcagramPaths
  env?: NodeJS.ProcessEnv
  secrets?: SecretStore
  logger?: Logger
  /** Also log to stderr (foreground runs). */
  console?: boolean
  /** Environment for the `orca` CLI; by default a minimal copy of `env`. */
  hostEnv?: NodeJS.ProcessEnv
}

interface Runtime {
  config: OrcagramConfig
  engine: Engine
  host: OrcaAgentHost
  messenger: TelegramMessenger
  poller: TelegramPoller
  api: ReturnType<typeof createApi>
  transcriber: Transcriber | null
}

interface TelegramInfo {
  connected: boolean
  botUsername: string | null
  chatTitle: string | null
}

const HOST_PROBE_TTL_MS = 10_000

/**
 * Settles like `work`, or rejects with the abort reason as soon as `signal` aborts. `work` itself
 * goes on; its outcome is then the caller's to deal with.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/**
 * The background service: owns the database, the single Telegram poller and the local API. It
 * runs unconfigured until `config.json` and the bot token exist, and picks up a new configuration
 * on `POST /v1/reload` without a restart.
 */
export class Daemon {
  readonly paths: OrcagramPaths
  readonly logger: Logger
  readonly bridge = new BridgeQueue()
  private readonly env: NodeJS.ProcessEnv
  private readonly secrets: SecretStore
  private readonly hostEnv: NodeJS.ProcessEnv | undefined
  private store: SqliteStore | null = null
  private server: ApiServer | null = null
  private lock: InstanceLock | null = null
  private runtime: Runtime | null = null
  private configError: string | null = null
  /** Why the engine is not running although the configuration is valid (a failed start). */
  private engineError: string | null = null
  private telegram: TelegramInfo = { connected: false, botUsername: null, chatTitle: null }
  private polling: { state: PollerState; error: string | null } = { state: 'stopped', error: null }
  private hostProbe: { at: number; reachable: boolean; version: string | null; error: string | null } | null =
    null
  private readonly startedAt = new Date()
  /** Tail of the lifecycle queue: start, reload and stop run one at a time, in call order. */
  private lifecycle: Promise<void> = Promise.resolve()
  /** Aborted by stop() before it queues: a start or reload in progress gives up its waits. */
  private readonly stopRequested = new AbortController()
  /**
   * Engine starts that stop() interrupted: the engine's own start goes on until it notices its
   * stop, and it still uses the store, so teardown waits for them before closing the store.
   */
  private readonly interruptedStarts = new Set<Promise<void>>()
  private stopping: Promise<void> | null = null
  /** Resolves once the daemon has stopped (after `POST /v1/shutdown` or a signal). */
  readonly stopped: Promise<void>
  private markStopped!: () => void

  constructor(options: DaemonOptions) {
    this.paths = options.paths
    this.env = options.env ?? process.env
    this.secrets = options.secrets ?? defaultSecretStore(options.paths.home, this.env)
    this.hostEnv = options.hostEnv
    this.logger =
      options.logger ??
      createLogger({
        level: (this.env.ORCAGRAM_LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error' | undefined) ?? 'info',
        scope: 'daemon',
        sinks: [new RotatingFileSink(options.paths.logFile), ...(options.console ? [new ConsoleSink()] : [])],
      })
    this.stopped = new Promise((resolve) => {
      this.markStopped = resolve
    })
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────────────────

  /** Runs a lifecycle transition after every earlier one has finished. */
  private serialize<T>(transition: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(transition)
    // The queue only orders transitions; each caller receives its own transition's outcome.
    this.lifecycle = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private refuseWhenStopping(): void {
    if (this.stopping) throw new OrcagramError('conflict', 'Orcagram is shutting down')
  }

  start(): Promise<void> {
    return this.serialize(async () => {
      this.refuseWhenStopping()
      await this.startServices()
    })
  }

  private async startServices(): Promise<void> {
    for (const dir of [this.paths.home, this.paths.logDir, this.paths.inboxDir, this.paths.backupDir])
      ensurePrivateDir(dir)
    this.lock = InstanceLock.acquire(this.paths.lockFile)
    try {
      this.store = new SqliteStore(this.paths.dbFile)
      const config = this.readConfig()
      const token = ensureApiToken(this.paths.apiTokenFile)
      registerSecret(token)
      this.server = new ApiServer({
        routes: this.routes(),
        logger: this.logger.child('api'),
        socketPath: this.paths.socketPath,
        tcp: config?.api.tcp === false ? null : { port: config?.api.port ?? 47_321, token },
      })
      const info = await this.server.start()
      this.writePortFile(info.tcpPort)
      this.logger.info('daemon started', {
        version: ORCAGRAM_VERSION,
        pid: process.pid,
        socket: info.socketPath,
        tcpPort: info.tcpPort,
      })
      if (config) await this.startRuntime(config)
      else this.logger.info('not configured yet: run `orcagram init`')
    } catch (err) {
      await this.teardown()
      throw err
    }
  }

  private writePortFile(port: number | null): void {
    if (port === null) fs.rmSync(this.paths.apiPortFile, { force: true })
    else fs.writeFileSync(this.paths.apiPortFile, `${port}\n`, { mode: 0o600 })
  }

  private readConfig(): OrcagramConfig | null {
    try {
      const config = loadConfig(this.paths.configFile)
      this.configError = null
      return config
    } catch (err) {
      this.configError = errorMessage(err)
      this.logger.error('invalid configuration', { err })
      return null
    }
  }

  /**
   * Builds and starts the engine and the poller. The runtime is published only once everything
   * runs; a failure tears the half-built runtime down and is reported by health, status and doctor
   * while the daemon keeps serving the API.
   */
  private async startRuntime(config: OrcagramConfig): Promise<void> {
    const store = this.store!
    const signal = this.stopRequested.signal
    let engine: Engine | null = null
    let starting: Promise<void> | null = null
    try {
      const token = this.secrets.get(config.telegram.tokenSecret)
      if (!token) {
        this.configError = `The bot token is missing from the ${this.secrets.kind} (entry "${config.telegram.tokenSecret}")`
        this.logger.error(this.configError)
        return
      }
      registerSecret(token)
      if (config.voice.engine === 'openai-api') registerSecret(this.secrets.get(config.voice.apiKeySecret))
      const api = createApi(token, config.telegram.apiBaseUrl)
      const messenger = new TelegramMessenger({
        api,
        chatId: config.telegram.chatId,
        logger: this.logger.child('telegram'),
      })
      const bin = resolveOrcaBin(config.host.orcaBin, this.env)
      if (!bin)
        this.logger.warn('the orca CLI was not found; install Orca or set host.orcaBin', {
          configured: config.host.orcaBin,
        })
      const host = new OrcaAgentHost({
        cli: new OrcaCli({ bin: bin ?? config.host.orcaBin ?? 'orca', env: this.hostEnv }),
        logger: this.logger.child('orca'),
        bridge: this.bridge,
      })
      const transcriber = createTranscriber(config.voice, this.secrets, this.env)
      engine = new Engine({
        host,
        messenger,
        store,
        config,
        logger: this.logger.child('engine'),
        orcagramHome: this.paths.home,
        inboxDir: this.paths.inboxDir,
        transcriber,
      })
      const running = engine
      // Update ids belong to one bot: a new token starts from that bot's own queue.
      const offsetKey = `telegram.offset.${token.split(':')[0]}`
      const poller = new TelegramPoller({
        api,
        logger: this.logger.child('poller'),
        loadOffset: () => store.getState<number>(offsetKey),
        saveOffset: (offset) => store.setState(offsetKey, offset),
        skipBacklog: true,
        onEvent: (event) => running.dispatch(event),
        onStateChange: (state, error) => {
          this.polling = { state, error }
          if (state === 'conflict')
            this.logger.warn('Telegram refuses polling: a webhook is set or another process polls this bot', {
              error,
            })
        },
      })

      // Each step talks to Telegram or Orca and may take long; stop() interrupts the waits.
      const probe = await untilAborted(
        messenger.probe().catch((err: unknown) => {
          this.logger.warn('Telegram probe failed', { err })
          return null
        }),
        signal,
      )
      this.telegram = {
        connected: probe?.connected ?? false,
        botUsername: probe?.botUsername ?? null,
        chatTitle: probe?.spaceTitle ?? null,
      }
      await this.registerBotCommands(config, api, signal)
      signal.throwIfAborted()
      starting = engine.start()
      await untilAborted(starting, signal)
      poller.start()
      this.runtime = { config, engine, host, messenger, poller, api, transcriber }
    } catch (err) {
      if (signal.aborted) {
        this.logger.info('engine start interrupted: Orcagram is stopping')
        // Engine.start() is still running and using the store; teardown waits for it to settle.
        if (starting)
          this.interruptedStarts.add(
            starting.then(
              () => undefined,
              (startErr: unknown) =>
                this.logger.debug('the interrupted engine start ended with an error', { err: startErr }),
            ),
          )
      } else {
        this.engineError = `Orcagram could not start: ${errorMessage(err)}`
        this.logger.error('engine start failed', { err })
      }
      if (engine)
        await engine
          .stop()
          .catch((stopErr: unknown) =>
            this.logger.error('stopping the engine after a failed start failed', { err: stopErr }),
          )
      return
    }
    this.logger.info('engine running', { bot: this.telegram.botUsername, chat: this.telegram.chatTitle })
  }

  /** The command menu of the group, set again only when the locale or chat changed. */
  private async registerBotCommands(
    config: OrcagramConfig,
    api: ReturnType<typeof createApi>,
    signal: AbortSignal,
  ): Promise<void> {
    const key = `${ORCAGRAM_VERSION}:${config.locale}:${config.telegram.chatId}`
    if (this.store!.getState<string>('telegram.commands') === key) return
    try {
      await registerCommands(api, config.telegram.chatId, config.locale, signal)
      this.store!.setState('telegram.commands', key)
    } catch (err) {
      if (!signal.aborted) this.logger.warn('could not register the command menu', { err })
    }
  }

  private async stopRuntime(): Promise<void> {
    const rt = this.runtime
    if (!rt) return
    this.runtime = null
    await rt.poller.stop()
    await rt.engine.stop()
    this.polling = { state: 'stopped', error: null }
  }

  /**
   * Re-reads config.json and the token, and restarts the engine with them. Runs after any start or
   * reload in progress; refused once the daemon is stopping.
   */
  reload(): Promise<void> {
    return this.serialize(async () => {
      this.refuseWhenStopping()
      await this.stopRuntime()
      this.engineError = null
      const config = this.readConfig()
      if (config) await this.startRuntime(config)
    })
  }

  /**
   * Stops after any start or reload in progress, so nothing starts after it. That one is told to
   * give up first: it stops waiting for the Telegram probe, the command menu and the engine's start,
   * and stops the engine. The engine's start itself runs until it notices that stop; the store is
   * closed only after it has settled, so it never writes to a closed database.
   */
  stop(reason = 'requested'): Promise<void> {
    if (!this.stopping) {
      this.logger.info('daemon stopping', { reason })
      this.stopRequested.abort(new OrcagramError('conflict', 'Orcagram is shutting down'))
      this.stopping = this.serialize(() => this.teardown()).finally(() => this.markStopped())
    }
    return this.stopping
  }

  private async teardown(): Promise<void> {
    await this.stopRuntime().catch((err) => this.logger.error('engine stop failed', { err }))
    this.bridge.close()
    await this.server?.stop().catch((err) => this.logger.error('API stop failed', { err }))
    this.server = null
    // An interrupted Engine.start() may still write: the store stays open until it has settled.
    await Promise.all(this.interruptedStarts)
    this.interruptedStarts.clear()
    this.store?.close()
    this.store = null
    this.lock?.release()
    this.lock = null
  }

  // ── state for the API ────────────────────────────────────────────────────────────────────

  health(): Health {
    return {
      service: 'orcagram',
      version: ORCAGRAM_VERSION,
      apiVersion: LOCAL_API_VERSION,
      pid: process.pid,
      startedAt: this.startedAt.toISOString(),
      configured: this.runtime !== null,
      lastError: this.configError ?? this.engineError,
    }
  }

  private engine(): Engine {
    if (this.runtime) return this.runtime.engine
    throw new OrcagramError(
      'not_configured',
      this.configError ?? this.engineError ?? 'Orcagram is not configured yet. Run `orcagram init`.',
    )
  }

  private async probeHost(): Promise<{ reachable: boolean; version: string | null; error: string | null }> {
    const rt = this.runtime
    if (!rt) return { reachable: false, version: null, error: 'not configured' }
    const cached = this.hostProbe
    if (cached && Date.now() - cached.at < HOST_PROBE_TTL_MS) return cached
    const probe = await rt.host.probe()
    this.hostProbe = { at: Date.now(), ...probe }
    return probe
  }

  async status(): Promise<Status> {
    const host = await this.probeHost()
    const rt = this.runtime
    const counts = rt
      ? rt.engine.counts()
      : {
          projects: 0,
          topics: 0,
          liveSessions: 0,
          working: 0,
          waiting: 0,
          idle: 0,
          pendingQuestions: 0,
          queuedMessages: 0,
        }
    const muted = rt?.engine.mutedUntil() ?? null
    return {
      health: this.health(),
      telegram: {
        connected: this.telegram.connected,
        botUsername: this.telegram.botUsername,
        chatTitle: this.telegram.chatTitle,
        polling: this.polling.state,
        lastError: this.configError ?? this.engineError ?? this.polling.error,
      },
      host: {
        kind: 'orca',
        reachable: host.reachable,
        version: host.version,
        lastError: host.error,
        bridge: this.bridge.connected(),
      },
      counts,
      mutedUntil: muted === null ? null : new Date(muted).toISOString(),
    }
  }

  async doctor(): Promise<Check[]> {
    const checks: Check[] = []
    const rt = this.runtime
    const config = rt?.config ?? null
    checks.push(
      this.configError
        ? {
            id: 'config',
            title: 'Configuration',
            status: 'fail',
            detail: this.configError,
            fix: 'orcagram init',
          }
        : config
          ? { id: 'config', title: 'Configuration', status: 'ok', detail: this.paths.configFile }
          : {
              id: 'config',
              title: 'Configuration',
              status: 'fail',
              detail: 'Orcagram is not configured',
              fix: 'orcagram init',
            },
    )
    if (this.engineError)
      checks.push({
        id: 'engine',
        title: 'Engine',
        status: 'fail',
        detail: this.engineError,
        fix: 'orcagram reload (details in the daemon log)',
      })
    if (!rt || !config) return checks

    let bot: BotInspection | null = null
    try {
      bot = await inspectBot(rt.api, config.telegram.chatId)
      checks.push({ id: 'telegram.bot', title: 'Telegram bot', status: 'ok', detail: `@${bot.bot.username}` })
    } catch (err) {
      checks.push({
        id: 'telegram.bot',
        title: 'Telegram bot',
        status: 'fail',
        detail: errorMessage(err),
        fix: 'Check the token: orcagram init --token-stdin',
      })
    }
    if (bot) {
      checks.push(
        bot.webhook.active
          ? {
              id: 'telegram.webhook',
              title: 'Update delivery',
              status: 'fail',
              detail: `A webhook to ${bot.webhook.host ?? 'another server'} receives this bot's updates, so Orcagram cannot poll`,
              fix: 'orcagram doctor --fix (saves the webhook settings to a backup, then removes it)',
            }
          : {
              id: 'telegram.webhook',
              title: 'Update delivery',
              status: 'ok',
              detail: 'long polling (no webhook)',
            },
      )
      if (!bot.chat)
        checks.push({
          id: 'telegram.chat',
          title: 'Group',
          status: 'fail',
          detail: bot.chatError ?? 'The bot cannot see the group',
          fix: 'Add the bot to the group as an administrator',
        })
      else {
        checks.push(
          bot.chat.isForum
            ? {
                id: 'telegram.chat',
                title: 'Group',
                status: 'ok',
                detail: `${bot.chat.title ?? bot.chat.id} (topics on)`,
              }
            : {
                id: 'telegram.chat',
                title: 'Group',
                status: 'fail',
                detail: `${bot.chat.title ?? bot.chat.id} has topics turned off`,
                fix: 'Group settings → Topics → on',
              },
        )
        const r = bot.rights
        const missing = [
          r?.canManageTopics ? null : 'Manage topics',
          r?.canPinMessages ? null : 'Pin messages',
          r?.canDeleteMessages ? null : 'Delete messages',
        ].filter((x): x is string => x !== null)
        checks.push(
          !r?.isAdmin
            ? {
                id: 'telegram.rights',
                title: 'Bot rights',
                status: 'fail',
                detail: 'The bot is not an administrator of the group',
                fix: 'Make the bot an administrator with Manage topics',
              }
            : !r.canManageTopics
              ? {
                  id: 'telegram.rights',
                  title: 'Bot rights',
                  status: 'fail',
                  detail: `Missing: ${missing.join(', ')}`,
                  fix: 'Group → Administrators → the bot → Manage topics',
                }
              : missing.length > 0
                ? {
                    id: 'telegram.rights',
                    title: 'Bot rights',
                    status: 'warn',
                    detail: `Missing: ${missing.join(', ')}`,
                  }
                : {
                    id: 'telegram.rights',
                    title: 'Bot rights',
                    status: 'ok',
                    detail: 'administrator, topics, pin, delete',
                  },
        )
      }
    }
    checks.push({
      id: 'telegram.polling',
      title: 'Polling',
      status: this.polling.state === 'running' ? 'ok' : this.polling.state === 'starting' ? 'warn' : 'fail',
      detail: this.polling.error ? `${this.polling.state}: ${this.polling.error}` : this.polling.state,
    })

    const probe = await rt.host.probe()
    this.hostProbe = { at: Date.now(), ...probe }
    checks.push(
      probe.reachable
        ? { id: 'orca', title: 'Orca', status: 'ok', detail: `Orca ${probe.version ?? '?'}` }
        : {
            id: 'orca',
            title: 'Orca',
            status: 'fail',
            detail: probe.error ?? 'unreachable',
            fix: 'Start Orca',
          },
    )
    if (probe.reachable) {
      try {
        const hooks = await rt.host.hookStatus()
        const missing = hooks.agents.filter((a) => !a.installed).map((a) => a.agent)
        checks.push(
          !hooks.enabled
            ? {
                id: 'orca.hooks',
                title: 'Agent status hooks',
                status: 'fail',
                detail: 'Orca agent hooks are off, so Orcagram cannot tell working agents from idle ones',
                fix: 'orca agent hooks on',
              }
            : {
                id: 'orca.hooks',
                title: 'Agent status hooks',
                status: missing.length ? 'warn' : 'ok',
                detail: missing.length ? `not installed for: ${missing.join(', ')}` : 'on',
              },
        )
      } catch (err) {
        checks.push({
          id: 'orca.hooks',
          title: 'Agent status hooks',
          status: 'warn',
          detail: errorMessage(err),
        })
      }
    }
    checks.push({
      id: 'orca.plugin',
      title: 'Orca plugin',
      status: this.bridge.connected() ? 'ok' : 'skip',
      detail: this.bridge.connected()
        ? 'connected (resume available)'
        : 'not connected: run `orcagram plugin install` to resume ended sessions from Telegram',
    })

    const integrity = this.store!.db.prepare('PRAGMA quick_check').get() as
      | { quick_check?: string }
      | undefined
    checks.push({
      id: 'database',
      title: 'Database',
      status: integrity?.quick_check === 'ok' ? 'ok' : 'fail',
      detail: integrity?.quick_check === 'ok' ? this.paths.dbFile : String(integrity?.quick_check),
    })

    if (rt.transcriber) {
      const voice = await rt.transcriber.available()
      checks.push({
        id: 'voice',
        title: 'Voice transcription',
        status: voice.ok ? 'ok' : 'warn',
        detail: `${rt.transcriber.engine}: ${voice.detail}`,
      })
    } else checks.push({ id: 'voice', title: 'Voice transcription', status: 'skip', detail: 'off' })

    const info = this.server?.info
    checks.push(
      info?.tcpError
        ? { id: 'api.tcp', title: 'Localhost API', status: 'warn', detail: info.tcpError }
        : {
            id: 'api.tcp',
            title: 'Localhost API',
            status: info?.tcpPort ? 'ok' : 'skip',
            detail: info?.tcpPort ? `127.0.0.1:${info.tcpPort}` : 'off',
          },
    )
    return checks
  }

  // ── routes ───────────────────────────────────────────────────────────────────────────────

  private routes(): Route[] {
    const waitSec = (ctx: RequestContext, max: number) => {
      const n = Number(ctx.query.get('wait') ?? '0')
      return Number.isFinite(n) ? Math.max(0, Math.min(max, Math.floor(n))) : 0
    }
    return [
      { method: 'GET', path: '/v1/health', handler: () => this.health() },
      { method: 'GET', path: '/v1/status', handler: () => this.status() },
      { method: 'GET', path: '/v1/doctor', handler: async () => ({ checks: await this.doctor() }) },
      { method: 'POST', path: '/v1/notify', handler: (ctx) => this.engine().notify(ctx.body as never) },
      { method: 'POST', path: '/v1/ask', handler: (ctx) => this.engine().ask(ctx.body as never, ctx.signal) },
      {
        method: 'GET',
        path: '/v1/questions/:id',
        handler: (ctx) => this.engine().getReply(ctx.params.id!, waitSec(ctx, 3600), ctx.signal),
      },
      {
        method: 'POST',
        path: '/v1/questions/:id/cancel',
        handler: (ctx) => this.engine().cancelQuestion(ctx.params.id!),
      },
      {
        method: 'GET',
        path: '/v1/sessions',
        handler: (ctx) => ({ sessions: this.engine().listSessions({ all: ctx.query.get('all') === '1' }) }),
      },
      { method: 'GET', path: '/v1/projects', handler: () => ({ projects: this.engine().listProjects() }) },
      {
        method: 'POST',
        path: '/v1/projects/:id',
        handler: (ctx) => this.engine().updateProject(ctx.params.id!, ctx.body as never),
      },
      { method: 'POST', path: '/v1/sync', handler: () => this.engine().sync() },
      { method: 'GET', path: '/v1/waiting', handler: () => ({ items: this.engine().waiting() }) },
      { method: 'POST', path: '/v1/whoami', handler: (ctx) => this.whoami(ctx.body) },
      {
        method: 'POST',
        path: '/v1/reload',
        handler: async () => {
          await this.reload()
          return this.health()
        },
      },
      {
        method: 'POST',
        path: '/v1/shutdown',
        handler: () => {
          setImmediate(() => void this.stop('api'))
          return { stopping: true }
        },
      },
      {
        method: 'POST',
        path: '/v1/host/events',
        handler: (ctx) => {
          const parsed = HostEventsRequestSchema.safeParse(ctx.body)
          if (!parsed.success) throw new OrcagramError('invalid_request', parsed.error.message)
          this.bridge.touch(parsed.data.bridgeId, parsed.data.capabilities)
          if (parsed.data.events.length > 0) this.runtime?.engine.ingestHostEvents(parsed.data.events)
          return { accepted: parsed.data.events.length }
        },
      },
      {
        method: 'GET',
        path: '/v1/bridge/commands',
        handler: async (ctx) => {
          this.bridge.touch(ctx.query.get('bridgeId') ?? 'orca-plugin')
          const handout = await this.bridge.next(waitSec(ctx, 60), ctx.signal)
          // Handed out only once the response is written; otherwise the next poll gets them again.
          ctx.onResponse(handout.settle)
          return { commands: handout.commands }
        },
      },
      {
        method: 'POST',
        path: '/v1/bridge/commands/:id',
        handler: (ctx) => {
          const parsed = BridgeCommandResultSchema.safeParse(ctx.body)
          if (!parsed.success) throw new OrcagramError('invalid_request', parsed.error.message)
          return { known: this.bridge.complete(ctx.params.id!, parsed.data) }
        },
      },
    ]
  }

  /** Who is calling, as Orcagram would attribute a notification (used by `doctor` and `status`). */
  private async whoami(body: unknown) {
    const rt = this.runtime
    if (!rt) this.engine()
    const parsed = CallerContextSchema.safeParse(
      (body as { caller?: unknown } | null)?.caller ?? collectCallerContext({}),
    )
    if (!parsed.success) throw new OrcagramError('invalid_request', parsed.error.message)
    const id = await rt!.host.resolveCaller(parsed.data)
    const project = id.projectId ? rt!.engine.store.getProject(id.projectId) : null
    return {
      projectId: id.projectId,
      projectName: project?.name ?? null,
      threadId: project?.threadId ?? null,
      worktreeId: id.worktreeId,
      branch: id.branch,
      agentType: id.session?.agentType ?? id.agentTypeHint,
      sessionId: id.session?.sessionId ?? null,
      state: id.session?.state ?? null,
    }
  }
}
