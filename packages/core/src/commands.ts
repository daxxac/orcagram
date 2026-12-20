import type { Logger } from '@orcagram/shared'
import { errorMessage, parseDuration, redactSecrets, truncate } from '@orcagram/shared'
import type { ActionRegistry } from './actions.js'
import type { DashboardService } from './dashboard.js'
import { STATIC_ACTIONS } from './dashboard.js'
import type { DeliveryService } from './delivery.js'
import { REACTION } from './delivery.js'
import { agentLabel } from './format/agents.js'
import { mdCodeBlock, mdEscape, plainSnippet } from './format/markdown.js'
import type { Strings } from './i18n.js'
import type { MuteService } from './mute.js'
import type { AgentHost, HostSession, TranscriptEntry } from './ports/agent-host.js'
import type { ButtonRows, InboundAction, InboundMessage, Messenger } from './ports/messenger.js'
import type { Store, StoredDelivery, StoredProject, StoredSession } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'
import { closePrompt } from './prompts.js'
import type { TurnRelay } from './relay.js'
import type { SessionRegistry } from './sessions.js'
import { toBinding } from './sessions.js'
import type { TopicService } from './topics.js'
import { collectWaiting, renderWaiting, sessionLine, type ViewDeps } from './views.js'

/** The part of the inbound router that commands reuse. */
export interface RoutingPrompts {
  offerLaunch(draft: StoredDelivery, headline: string): Promise<void>
}

export interface CommandDeps {
  host: AgentHost
  store: Store
  messenger: Messenger
  logger: Logger
  clock: Clock
  strings: () => Strings
  topics: TopicService
  sessions: SessionRegistry
  delivery: DeliveryService
  actions: ActionRegistry
  dashboard: DashboardService
  mute: MuteService
  relay: TurnRelay
  views: ViewDeps
  routing: () => RoutingPrompts
  onChange: () => void
}

interface Ctx {
  threadId: number | null
  project: StoredProject | null
  replyToMessageId: number | null
  /** Message to answer to (the command, or the message carrying the pressed button). */
  messageId: number | null
}

type SessionCommand = 'screen' | 'last' | 'stop'

export const COMMANDS = [
  'help',
  'start',
  'waiting',
  'status',
  'all',
  'agents',
  'new',
  'stop',
  'resume',
  'screen',
  'last',
  'queue',
  'mute',
  'unmute',
  'mirror',
  'sync',
  'dashboard',
  'bind',
] as const
type CommandName = (typeof COMMANDS)[number]

/** Descriptions registered with Telegram's command menu. */
export const COMMAND_MENU: Record<'en' | 'ru', Array<{ command: CommandName; description: string }>> = {
  en: [
    { command: 'waiting', description: 'Who is waiting for me' },
    { command: 'status', description: 'Agents of this project' },
    { command: 'all', description: 'Agents of every project' },
    { command: 'agents', description: 'Agents with screen / last reply / stop' },
    { command: 'screen', description: 'Terminal snapshot' },
    { command: 'last', description: 'Last reply of an agent' },
    { command: 'new', description: 'Start a new agent session' },
    { command: 'stop', description: 'Stop an agent' },
    { command: 'resume', description: 'Resume an ended session' },
    { command: 'queue', description: 'Queued messages' },
    { command: 'mute', description: 'Silence notifications (e.g. /mute 1h)' },
    { command: 'unmute', description: 'Sound back on' },
    { command: 'mirror', description: 'Show every agent answer here (on/off)' },
    { command: 'sync', description: 'Sync projects and topics' },
    { command: 'dashboard', description: 'Re-post the pinned dashboard' },
    { command: 'bind', description: 'Bind this topic to a project' },
    { command: 'help', description: 'How Orcagram works' },
  ],
  ru: [
    { command: 'waiting', description: 'Кто меня ждёт' },
    { command: 'status', description: 'Агенты этого проекта' },
    { command: 'all', description: 'Агенты всех проектов' },
    { command: 'agents', description: 'Агенты: экран / последний ответ / стоп' },
    { command: 'screen', description: 'Снимок терминала' },
    { command: 'last', description: 'Последний ответ агента' },
    { command: 'new', description: 'Новая сессия агента' },
    { command: 'stop', description: 'Остановить агента' },
    { command: 'resume', description: 'Возобновить завершённую сессию' },
    { command: 'queue', description: 'Очередь сообщений' },
    { command: 'mute', description: 'Без звука (например, /mute 1h)' },
    { command: 'unmute', description: 'Вернуть звук' },
    { command: 'mirror', description: 'Показывать здесь все ответы агентов (on/off)' },
    { command: 'sync', description: 'Синхронизировать проекты и топики' },
    { command: 'dashboard', description: 'Заново закрепить дашборд' },
    { command: 'bind', description: 'Привязать топик к проекту' },
    { command: 'help', description: 'Как работает Orcagram' },
  ],
}

const SCREEN_CHARS = 3500
const RECENT_ENDED_MS = 24 * 3600 * 1000

/** Telegram commands and the buttons they produce. */
export class CommandHandler {
  private botUsername: string | null = null

  constructor(private readonly deps: CommandDeps) {}

  /** For best-effort UI touches (reactions, spinner answers, edits): failures are logged, not fatal. */
  private readonly soft = (err: unknown): void => {
    this.deps.logger.debug('best-effort Telegram call failed', { err })
  }

  get s(): Strings {
    return this.deps.strings()
  }

  setBotUsername(username: string | null): void {
    this.botUsername = username
  }

  /**
   * Who a `/command` is for:
   * - `us`: a bare command of ours, or one addressed to this bot (`/status@orcagram_bot`); while
   *   this bot's name is unknown (the startup probe failed), any of ours however addressed;
   * - `other`: addressed to another bot — or, while this bot's name is unknown, to any bot and not
   *   one of ours. Nobody here handles it, and it is never typed into an agent;
   * - `agent`: a bare command Orcagram does not know: the agent's own (`/compact`).
   */
  addressee(name: string, bot: string | null): 'us' | 'other' | 'agent' {
    const ours = (COMMANDS as readonly string[]).includes(name)
    if (bot === null) return ours ? 'us' : 'agent'
    if (this.botUsername !== null)
      return bot.toLowerCase() === this.botUsername.toLowerCase() ? 'us' : 'other'
    return ours ? 'us' : 'other'
  }

  private ctxFromMessage(event: InboundMessage): Ctx {
    return {
      threadId: event.threadId,
      project: event.threadId !== null ? this.deps.store.getProjectByThread(event.threadId) : null,
      replyToMessageId: event.replyToMessageId,
      messageId: event.messageId,
    }
  }

  private ctxFromAction(event: InboundAction): Ctx {
    return {
      threadId: event.threadId,
      project: event.threadId !== null ? this.deps.store.getProjectByThread(event.threadId) : null,
      replyToMessageId: null,
      messageId: event.messageId,
    }
  }

  /** 👌 on the command: it did what it said, nothing more to tell. */
  private async done(ctx: Ctx): Promise<void> {
    if (ctx.messageId !== null) await this.deps.messenger.react(ctx.messageId, REACTION.done).catch(this.soft)
  }

  private async send(ctx: Ctx, markdown: string, buttons?: ButtonRows): Promise<number | undefined> {
    const [id] = await this.deps.messenger.sendText(ctx.threadId, {
      markdown,
      buttons,
      replyTo: ctx.messageId ?? undefined,
      silent: true,
    })
    return id
  }

  async run(name: string, args: string, event: InboundMessage): Promise<void> {
    const ctx = this.ctxFromMessage(event)
    if (!(COMMANDS as readonly string[]).includes(name)) {
      // Addressed to this bot, but not a command it has.
      await this.send(ctx, this.s.unknownCommand(mdEscape(`/${name}`)))
      return
    }
    try {
      await this.dispatch(name as CommandName, args, ctx)
    } catch (err) {
      this.deps.logger.error('command failed', { command: name, err })
      await this.send(ctx, this.s.deliveryFailed(mdEscape(errorMessage(err)))).catch(this.soft)
    }
  }

  private async dispatch(name: CommandName, args: string, ctx: Ctx): Promise<void> {
    const s = this.s
    switch (name) {
      case 'help':
      case 'start':
        await this.send(ctx, s.help, [[{ text: s.whoIsWaiting, data: STATIC_ACTIONS.waiting }]])
        return
      case 'waiting':
        await this.waiting(ctx)
        return
      case 'status':
        if (ctx.project) await this.status(ctx, ctx.project)
        else await this.all(ctx)
        return
      case 'all':
        await this.all(ctx)
        return
      case 'agents':
        await this.agents(ctx)
        return
      case 'screen':
      case 'last':
      case 'stop': {
        const session = await this.pickTarget(ctx, name)
        if (session) await this.sessionCommand(ctx, name, session)
        return
      }
      case 'new':
        await this.newSession(ctx, args)
        return
      case 'resume':
        await this.resume(ctx)
        return
      case 'queue':
        await this.queue(ctx)
        return
      case 'mute':
        await this.muteCommand(ctx, args)
        return
      case 'unmute': {
        this.deps.mute.unmute(ctx.project?.id ?? null)
        await this.done(ctx)
        return
      }
      case 'mirror': {
        const on = args.toLowerCase()
        if (on !== 'on' && on !== 'off') {
          await this.send(ctx, s.mirrorUsage)
          return
        }
        // In a project topic: that project; in General: every project without its own setting.
        this.deps.relay.setMirror(ctx.project?.id ?? null, on === 'on')
        await this.done(ctx)
        return
      }
      case 'sync': {
        const report = await this.deps.topics.sync()
        this.deps.onChange()
        // New and renamed topics show up in the topic list; only problems need words.
        if (report.errors.length === 0) {
          await this.done(ctx)
          return
        }
        const lines = [
          s.syncDone(report.topicsCreated.length, report.topicsRenamed.length, report.projectsRemoved.length),
        ]
        for (const e of report.errors.slice(0, 10))
          lines.push(`• ${mdEscape(e.project)}: ${mdEscape(e.error)}`)
        await this.send(ctx, lines.join('\n'))
        return
      }
      case 'dashboard':
        await this.deps.dashboard.repost()
        return
      case 'bind':
        await this.bind(ctx, args)
        return
    }
  }

  private scopeName(ctx: Ctx): string {
    return ctx.project ? mdEscape(ctx.project.topicTitle ?? ctx.project.name) : this.s.scopeAll
  }

  // ── lists ────────────────────────────────────────────────────────────────────────────────

  private async waiting(ctx: Ctx): Promise<void> {
    const items = collectWaiting(this.deps.views)
    await this.send(ctx, renderWaiting(this.deps.views, items))
  }

  private async status(ctx: Ctx, project: StoredProject): Promise<void> {
    const s = this.s
    const live = this.deps.sessions.live(project.id)
    const lines = [s.statusTitle(mdEscape(project.topicTitle ?? project.name)), '']
    if (live.length === 0) lines.push(s.noAgentsShort)
    for (const session of live)
      lines.push(sessionLine(this.deps.views, session, { withTitle: this.ambiguous(live, session) }))
    await this.send(ctx, lines.join('\n'))
  }

  private async all(ctx: Ctx): Promise<void> {
    const s = this.s
    const { store } = this.deps
    const live = this.deps.sessions.live()
    const byProject = new Map<string, StoredSession[]>()
    for (const session of live) {
      const key = session.projectId ?? ''
      byProject.set(key, [...(byProject.get(key) ?? []), session])
    }
    const lines = [s.allTitle]
    if (live.length === 0) lines.push('', s.dashboardEmpty)
    const entries = [...byProject.entries()].sort(([a], [b]) =>
      (store.getProject(a)?.name ?? a).localeCompare(store.getProject(b)?.name ?? b),
    )
    for (const [projectId, sessions] of entries) {
      const project = projectId ? store.getProject(projectId) : null
      lines.push('', `**${mdEscape(project?.topicTitle ?? project?.name ?? '—')}**`)
      for (const session of sessions)
        lines.push(sessionLine(this.deps.views, session, { withTitle: this.ambiguous(sessions, session) }))
    }
    await this.send(ctx, lines.join('\n'))
  }

  private ambiguous(sessions: StoredSession[], session: StoredSession): boolean {
    return sessions.filter((x) => x.agentType === session.agentType && x.branch === session.branch).length > 1
  }

  /** Numbered agents with one row of buttons each: screen · last reply · stop. */
  private async agents(ctx: Ctx): Promise<void> {
    const s = this.s
    const caps = this.deps.host.capabilities()
    const live = this.deps.sessions
      .live(ctx.project?.id)
      .filter((x) => x.kind === 'terminal')
      .slice(0, 10)
    if (live.length === 0) {
      await this.send(ctx, ctx.project ? s.noLiveAgents(this.scopeName(ctx)) : s.dashboardEmpty)
      return
    }
    const lines: string[] = []
    const rows: ButtonRows = []
    live.forEach((session, i) => {
      const n = i + 1
      const project = !ctx.project && session.projectId ? this.deps.store.getProject(session.projectId) : null
      const prefix = project ? `${mdEscape(project.topicTitle ?? project.name)} · ` : ''
      lines.push(
        `${n}. ${prefix}${sessionLine(this.deps.views, session, { withTitle: this.ambiguous(live, session) })}`,
      )
      const group = this.deps.actions.group()
      const row = []
      if (caps.readScreen)
        row.push(group.button('command', `📺 ${n}`, { command: 'screen', sessionId: session.sessionId }))
      row.push(group.button('command', `💬 ${n}`, { command: 'last', sessionId: session.sessionId }))
      if (caps.interrupt || caps.close)
        row.push(group.button('command', `⏹ ${n}`, { command: 'stop', sessionId: session.sessionId }))
      rows.push(row)
    })
    await this.send(ctx, lines.join('\n'), rows)
  }

  private async queue(ctx: Ctx): Promise<void> {
    const s = this.s
    const { store } = this.deps
    const queued = store
      .listDeliveries(
        ctx.project ? { status: ['queued'], projectId: ctx.project.id } : { status: ['queued'] },
      )
      .filter((d) => d.origin !== 'answer')
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, 12)
    if (queued.length === 0) {
      await this.send(ctx, s.queueEmpty)
      return
    }
    const lines = [s.queueTitle, '']
    const buttons: ButtonRows = []
    let row: ButtonRows[number] = []
    queued.forEach((d, i) => {
      const session = d.sessionId ? store.getSession(d.sessionId) : null
      const who = agentLabel({ agentType: d.agentType, branch: session?.branch ?? null })
      lines.push(`${i + 1}. ${mdEscape(who)} — «${mdEscape(plainSnippet(d.text, 60))}»`)
      row.push(this.deps.actions.group().button('cancel_delivery', `✖ ${i + 1}`, { deliveryId: d.id }))
      if (row.length === 4) {
        buttons.push(row)
        row = []
      }
    })
    if (row.length) buttons.push(row)
    await this.send(ctx, lines.join('\n'), buttons)
  }

  // ── per-session commands ─────────────────────────────────────────────────────────────────

  private sessionFromReply(replyToMessageId: number | null): StoredSession | null {
    if (replyToMessageId === null) return null
    const binding = this.deps.store.getBinding(replyToMessageId)
    return binding?.sessionId ? this.deps.store.getSession(binding.sessionId) : null
  }

  /** The agent a command is about: the replied-to agent, the only one, or a choice. */
  private async pickTarget(ctx: Ctx, command: SessionCommand): Promise<StoredSession | null> {
    const fromReply = this.sessionFromReply(ctx.replyToMessageId)
    if (fromReply) return fromReply
    const live = this.deps.sessions.live(ctx.project?.id).filter((x) => x.kind === 'terminal')
    if (live.length === 1) return live[0]!
    if (live.length === 0) {
      await this.send(ctx, ctx.project ? this.s.noLiveAgents(this.scopeName(ctx)) : this.s.dashboardEmpty)
      return null
    }
    const rows: ButtonRows = live.slice(0, 12).map((x) => [
      this.deps.actions
        .group()
        .button(
          'command',
          agentLabel(
            { agentType: x.agentType, branch: x.branch, title: x.title, withTitle: this.ambiguous(live, x) },
            56,
          ),
          {
            command,
            sessionId: x.sessionId,
          },
        ),
    ])
    const title =
      command === 'screen' ? this.s.showScreen : command === 'last' ? this.s.lastReply : this.s.stopAgent
    await this.send(ctx, this.s.chooseAgentFor(title), rows)
    return null
  }

  private async sessionCommand(ctx: Ctx, command: SessionCommand, session: StoredSession): Promise<void> {
    if (command === 'screen') return this.screen(ctx, session)
    if (command === 'last') return this.last(ctx, session)
    return this.stopPrompt(ctx, session)
  }

  /** Re-checks that the session is still what it was; reports and returns null otherwise. */
  private async liveHostSession(ctx: Ctx, session: StoredSession): Promise<HostSession | null> {
    const label = mdEscape(agentLabel(session))
    const verdict = await this.deps.host.verifySession(toBinding(session))
    if (verdict.status === 'live' || verdict.status === 'moved')
      return this.rememberAndReturn(verdict.session)
    await this.send(ctx, verdict.status === 'unknown' ? this.s.hostUnavailable : this.s.agentGone(label))
    return null
  }

  private rememberAndReturn(session: HostSession): HostSession {
    this.deps.sessions.remember(session)
    return session
  }

  private async screen(ctx: Ctx, session: StoredSession): Promise<void> {
    const s = this.s
    if (!this.deps.host.capabilities().readScreen) {
      await this.send(ctx, s.notSupported)
      return
    }
    const live = await this.liveHostSession(ctx, session)
    if (!live) return
    // Redacted whole, before anything is cut: a cut through a key would hide it from the rules.
    const lines = redactSecrets((await this.deps.host.readScreen(live, 80)).join('\n')).split('\n')
    const kept: string[] = []
    let size = 0
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.replace(/\s+$/, '')
      if (size + line.length + 1 > SCREEN_CHARS) break
      kept.unshift(line)
      size += line.length + 1
    }
    while (kept.length && !kept[0]!.trim()) kept.shift()
    const text = kept.join('\n')
    const label = mdEscape(agentLabel(session))
    const body = text.trim() ? mdCodeBlock(text) : s.nothingYet
    const refresh = this.deps.actions
      .group()
      .button('command', s.refresh, { command: 'screen', sessionId: session.sessionId })
    await this.send(ctx, `${s.screenTitle(label)}\n${body}`, [[refresh]])
  }

  private async last(ctx: Ctx, session: StoredSession): Promise<void> {
    const s = this.s
    const { host, logger } = this.deps
    let said: TranscriptEntry | undefined
    if (host.capabilities().readTranscript) {
      try {
        const { entries } = await host.readTranscript(session.sessionId, 20)
        said = [...entries].reverse().find((e) => e.role === 'assistant' && e.text.trim())
      } catch (err) {
        logger.warn('transcript read failed; using the last message the host reported', { err })
      }
    }
    const text = said?.text ?? session.lastAssistantMessage
    const label = mdEscape(agentLabel(session))
    const cut = said?.clipped ? `\n\n${s.answerClipped}` : ''
    // Redacted before it is cut: a cut through a key would hide it from the rules.
    const body = text?.trim() ? `${truncate(redactSecrets(text.trim()), SCREEN_CHARS)}${cut}` : s.nothingYet
    await this.send(ctx, `${s.lastTitle(label)}\n\n${body}`)
  }

  private async stopPrompt(ctx: Ctx, session: StoredSession): Promise<void> {
    const s = this.s
    const caps = this.deps.host.capabilities()
    const group = this.deps.actions.group()
    const row = []
    if (caps.interrupt)
      row.push(group.button('confirm', s.interruptTurn, { op: 'interrupt', sessionId: session.sessionId }))
    if (caps.close)
      row.push(group.button('confirm', s.closeTerminal, { op: 'close', sessionId: session.sessionId }))
    if (row.length === 0) {
      await this.send(ctx, s.notSupported)
      return
    }
    const rows: ButtonRows = [row, [group.button('cancel_draft', s.cancel, {})]]
    await this.send(ctx, s.stopPrompt(mdEscape(agentLabel(session))), rows)
  }

  private async newSession(ctx: Ctx, args: string): Promise<void> {
    if (!ctx.project) {
      await this.send(ctx, this.s.commandNeedsTopic)
      return
    }
    if (!this.deps.host.capabilities().launch) {
      await this.send(ctx, this.s.notSupported)
      return
    }
    const draft = this.deps.delivery.createDraft({
      origin: 'message',
      text: args,
      threadId: ctx.threadId,
      sourceMessageId: ctx.messageId,
      projectId: ctx.project.id,
    })
    await this.deps.routing().offerLaunch(draft, this.s.newPrompt)
  }

  private async resume(ctx: Ctx): Promise<void> {
    const s = this.s
    if (!ctx.project) {
      await this.send(ctx, s.commandNeedsTopic)
      return
    }
    if (!this.deps.host.capabilities().resume) {
      await this.send(ctx, s.resumeUnsupported)
      return
    }
    const ended = this.deps.sessions.recentlyEnded(ctx.project.id, RECENT_ENDED_MS).slice(0, 8)
    if (ended.length === 0) {
      await this.send(ctx, s.noEndedSessions)
      return
    }
    const rows: ButtonRows = ended.map((x) => [
      this.deps.actions
        .group()
        .button(
          'resume',
          `🔁 ${agentLabel({ agentType: x.agentType, branch: x.branch, title: x.title, withTitle: true }, 56)}`,
          {
            sessionId: x.sessionId,
          },
        ),
    ])
    await this.send(ctx, s.resumeList, rows)
  }

  private async muteCommand(ctx: Ctx, args: string): Promise<void> {
    const ms = args ? parseDuration(args) : 3_600_000
    if (ms === null || ms <= 0) {
      await this.send(ctx, this.s.muteUsage)
      return
    }
    this.deps.mute.mute(ctx.project?.id ?? null, this.deps.clock.now() + ms)
    await this.done(ctx)
  }

  private async bind(ctx: Ctx, args: string): Promise<void> {
    const s = this.s
    const { store } = this.deps
    if (ctx.threadId === null) {
      await this.send(ctx, s.commandNeedsTopic)
      return
    }
    const projects = store.listProjects().filter((p) => !p.removed)
    if (args) {
      const needle = args.trim().toLowerCase()
      const exact = projects.filter((p) => p.id.toLowerCase() === needle || p.name.toLowerCase() === needle)
      const match =
        exact.length === 1 ? exact : projects.filter((p) => p.name.toLowerCase().startsWith(needle))
      if (match.length === 1) {
        this.deps.topics.bindThread(match[0]!.id, ctx.threadId, null)
        await this.done(ctx)
        this.deps.onChange()
        return
      }
    }
    const candidates = projects
      .filter((p) => p.threadId === null && p.mode !== 'off')
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 24)
    if (candidates.length === 0) {
      await this.send(ctx, s.bindNothing)
      return
    }
    const group = this.deps.actions.group()
    const rows: ButtonRows = []
    for (let i = 0; i < candidates.length; i += 2) {
      rows.push(
        candidates.slice(i, i + 2).map((p) =>
          group.button('confirm', truncate(p.name, 30), {
            op: 'bind',
            projectId: p.id,
            threadId: ctx.threadId,
          }),
        ),
      )
    }
    rows.push([group.button('cancel_draft', s.cancel, {})])
    await this.send(ctx, s.bindPrompt, rows)
  }

  // ── buttons ──────────────────────────────────────────────────────────────────────────────

  /** Informational buttons (`command` actions): screen, last reply, stop prompt. */
  async button(event: InboundAction, payload: Record<string, unknown>): Promise<void> {
    const ctx = this.ctxFromAction(event)
    const session =
      typeof payload.sessionId === 'string' ? this.deps.store.getSession(payload.sessionId) : null
    const command = payload.command
    if (!session || (command !== 'screen' && command !== 'last' && command !== 'stop')) return
    await this.sessionCommand(ctx, command, session)
  }

  /** Static dashboard buttons (`cmd:*`). */
  async staticButton(event: InboundAction): Promise<void> {
    const ctx = this.ctxFromAction(event)
    if (event.data === STATIC_ACTIONS.refresh) {
      await this.deps.sessions.refresh()
      await this.deps.dashboard.update(true)
    } else if (event.data === STATIC_ACTIONS.waiting) {
      await this.waiting({ ...ctx, messageId: null })
    }
  }

  /**
   * One-time confirmation buttons: stop an agent, bind a topic. The prompt goes away and the command
   * (or card) it came from gets the reaction.
   */
  async confirmed(event: InboundAction, payload: Record<string, unknown>): Promise<void> {
    const s = this.s
    const { host, store } = this.deps
    const origin = event.replyToMessageId
    const close = (emoji: string, fallback: string) =>
      closePrompt(this.deps, event.messageId, origin, emoji, fallback)
    if (
      payload.op === 'bind' &&
      typeof payload.projectId === 'string' &&
      typeof payload.threadId === 'number'
    ) {
      const bound = this.deps.topics.bindThread(payload.projectId, payload.threadId, null)
      await close(REACTION.done, s.bound(mdEscape(bound.name)))
      this.deps.onChange()
      return
    }
    if ((payload.op === 'interrupt' || payload.op === 'close') && typeof payload.sessionId === 'string') {
      const session = store.getSession(payload.sessionId)
      if (!session) return
      // The explanation, if the agent is gone, answers the command rather than the closing prompt.
      const ctx = { ...this.ctxFromAction(event), messageId: origin ?? event.messageId }
      const live = await this.liveHostSession(ctx, session)
      if (!live) {
        await close(REACTION.failed, s.cancelled)
        return
      }
      await host.stopSession(live, payload.op)
      const label = mdEscape(agentLabel(session))
      await close(REACTION.done, payload.op === 'interrupt' ? s.interrupted(label) : s.closed(label))
      store.audit({
        at: this.deps.clock.now(),
        event: `session.${payload.op}`,
        details: { sessionId: session.sessionId },
      })
      this.deps.onChange()
    }
  }
}
