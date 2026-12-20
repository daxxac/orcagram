import type { Logger } from '@orcagram/shared'
import { isOrcagramError } from '@orcagram/shared'
import { Coalescer } from './coalesce.js'
import type { OrcagramConfig } from './config.js'
import type { Strings } from './i18n.js'
import type { ButtonRows, Messenger } from './ports/messenger.js'
import type { Store } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'
import { renderDashboard, type ViewDeps } from './views.js'

/** Callback data of buttons that only show information; they never expire. */
export const STATIC_ACTIONS = {
  refresh: 'cmd:refresh',
  waiting: 'cmd:waiting',
  /** What a closed card shows instead of its buttons (the answer chosen, expired); does nothing. */
  chosen: 'cmd:chosen',
} as const

interface DashboardState {
  messageId: number
  contentKey: string
  editedAt: number
}

export interface DashboardDeps {
  store: Store
  messenger: Messenger
  config: OrcagramConfig
  logger: Logger
  clock: Clock
  strings: () => Strings
  views: ViewDeps
}

/**
 * The live status board: one pinned message in General, edited in place when something changes,
 * at most once per `dashboard.minEditIntervalSec`. At most one redraw runs at a time and at most
 * one more waits behind it, so the board is never posted (or pinned) twice.
 */
export class DashboardService {
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly draws = new Coalescer(() => this.draw())
  /** A waiting redraw must also refresh the timestamp. */
  private force = false
  private dirty = false
  private stopped = false

  constructor(private readonly deps: DashboardDeps) {}

  buttons(): ButtonRows {
    const s = this.deps.strings()
    return [
      [
        { text: s.refresh, data: STATIC_ACTIONS.refresh },
        { text: s.whoIsWaiting, data: STATIC_ACTIONS.waiting },
      ],
    ]
  }

  private state(): DashboardState | null {
    return this.deps.store.getState<DashboardState>('dashboard')
  }

  /** Marks the board stale; it is redrawn as soon as the edit interval allows. */
  request(): void {
    if (!this.deps.config.dashboard.enabled || this.stopped) return
    this.dirty = true
    if (this.timer || this.draws.busy) return
    const last = this.state()?.editedAt ?? 0
    const wait = Math.max(
      0,
      last + this.deps.config.dashboard.minEditIntervalSec * 1000 - this.deps.clock.now(),
    )
    this.timer = setTimeout(() => {
      this.timer = null
      void this.update(false)
    }, wait)
    this.timer.unref?.()
  }

  /** Redraws now; `force` also refreshes the timestamp when nothing else changed. */
  async update(force: boolean): Promise<void> {
    if (!this.deps.config.dashboard.enabled) return
    this.force ||= force
    await this.draws.run()
    if (this.dirty && !this.stopped) this.request()
  }

  /** Posts a fresh board (and pins it), removing the previous one. */
  async repost(): Promise<void> {
    const previous = this.state()
    this.deps.store.setState('dashboard', null)
    if (previous) {
      await this.deps.messenger.deleteMessage(previous.messageId).catch((err) => {
        this.deps.logger.debug('old dashboard not deleted', { err })
      })
    }
    await this.update(true)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private async draw(): Promise<void> {
    const { messenger, store, clock, logger, config } = this.deps
    const force = this.force
    this.force = false
    this.dirty = false
    const view = renderDashboard(this.deps.views)
    const state = this.state()
    if (state && !force && state.contentKey === view.contentKey) return
    const message = { markdown: view.markdown, buttons: this.buttons(), silent: true }
    try {
      if (state) {
        try {
          await messenger.editText(state.messageId, message)
          store.setState<DashboardState>('dashboard', {
            ...state,
            contentKey: view.contentKey,
            editedAt: clock.now(),
          })
          return
        } catch (err) {
          if (!isOrcagramError(err, 'not_found')) throw err
          logger.info('dashboard message is gone; posting a new one')
        }
      }
      const [messageId] = await messenger.sendText(null, message)
      if (messageId === undefined) return
      store.setState<DashboardState>('dashboard', {
        messageId,
        contentKey: view.contentKey,
        editedAt: clock.now(),
      })
      if (config.dashboard.pin) {
        await messenger.pin(messageId).catch((err) => logger.warn('could not pin the dashboard', { err }))
      }
    } catch (err) {
      logger.warn('dashboard update failed', { err })
    }
  }
}
