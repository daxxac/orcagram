import type { InboundEvent } from '@orcagram/core'
import type { Logger } from '@orcagram/shared'
import { sleep } from '@orcagram/shared'
import { type Api, GrammyError } from 'grammy'
import { isConflict, toOrcagramError } from './errors.js'
import { grammySignal } from './messenger.js'
import { ALLOWED_UPDATES, mapUpdate } from './updates.js'

/** `starting`: polling began and Telegram has not answered the first request yet. */
export type PollerState = 'stopped' | 'starting' | 'running' | 'conflict' | 'error'

export interface PollerOptions {
  api: Api
  logger: Logger
  /** Next update id to fetch, persisted across restarts; null before the first poll of this bot. */
  loadOffset(): number | null
  saveOffset(offset: number): void
  /** Accepts one update; throwing leaves it unconfirmed, so Telegram delivers it again. */
  onEvent(event: InboundEvent): void
  onStateChange?(state: PollerState, error: string | null): void
  timeoutSec?: number
  /**
   * When no offset is stored yet, confirm the updates already waiting without handling them: they
   * were sent before Orcagram was connected (for example to a webhook it replaced).
   */
  skipBacklog?: boolean
}

/**
 * Long polling with a persisted offset. Exactly one poller may run per bot: Telegram answers a
 * second one (or a configured webhook) with 409, which is reported, never fought over.
 */
export class TelegramPoller {
  private abort: AbortController | null = null
  private running: Promise<void> | null = null
  private current: PollerState = 'stopped'
  private error: string | null = null

  constructor(private readonly options: PollerOptions) {}

  get state(): PollerState {
    return this.current
  }

  get lastError(): string | null {
    return this.error
  }

  start(): void {
    if (this.running) return
    this.abort = new AbortController()
    this.setState('starting', null)
    this.running = this.loop(this.abort.signal)
  }

  async stop(): Promise<void> {
    this.abort?.abort()
    await this.running
    this.running = null
    this.setState('stopped', null)
  }

  private setState(state: PollerState, error: string | null): void {
    if (state === this.current && error === this.error) return
    this.current = state
    this.error = error
    this.options.onStateChange?.(state, error)
  }

  private async loop(signal: AbortSignal): Promise<void> {
    const { api, logger } = this.options
    let offset = this.options.loadOffset() ?? undefined
    let failures = 0
    let skipBacklog = offset === undefined && this.options.skipBacklog === true
    // The first request does not wait for new updates: Telegram answers at once with the backlog,
    // or with 409 when a webhook or another poller holds the bot, so the state is known right away.
    let confirmed = false
    while (!signal.aborted) {
      try {
        if (skipBacklog) {
          // offset -1 returns only the newest waiting update and confirms every older one.
          const [last] = await api.getUpdates(
            { offset: -1, timeout: 0, allowed_updates: [...ALLOWED_UPDATES] },
            grammySignal(signal),
          )
          offset = last ? last.update_id + 1 : 0
          this.options.saveOffset(offset)
          if (last)
            logger.info('skipped updates sent before Orcagram was connected', { upTo: last.update_id })
          skipBacklog = false
          confirmed = true
          failures = 0
          this.setState('running', null)
          continue
        }
        const updates = await api.getUpdates(
          {
            offset,
            timeout: confirmed ? (this.options.timeoutSec ?? 50) : 0,
            allowed_updates: [...ALLOWED_UPDATES],
          },
          grammySignal(signal),
        )
        confirmed = true
        failures = 0
        this.setState('running', null)
        // The offset moves past an update only once `onEvent` has accepted (and recorded) it. When
        // it throws, the update and the rest of the batch are fetched again after the back-off;
        // the ones already accepted are recognised by the store's de-duplication.
        const before = offset
        try {
          for (const update of updates) {
            const event = mapUpdate(update)
            if (event) this.options.onEvent(event)
            offset = update.update_id + 1
          }
        } finally {
          if (offset !== undefined && offset !== before) this.options.saveOffset(offset)
        }
      } catch (err) {
        if (signal.aborted) break
        failures++
        if (isConflict(err)) {
          const message = (err as GrammyError).description
          if (this.current !== 'conflict')
            logger.error('another consumer is reading this bot’s updates', { error: message })
          this.setState('conflict', message)
          await sleep(30_000, signal)
          continue
        }
        const error = toOrcagramError(err, 'getUpdates')
        this.setState('error', error.message)
        const unauthorized = err instanceof GrammyError && err.error_code === 401
        const wait = unauthorized ? 60_000 : Math.min(30_000, 1000 * 2 ** Math.min(failures, 5))
        logger.warn('polling failed', { error: error.message, retryInMs: wait })
        await sleep(wait, signal)
      }
    }
  }
}
