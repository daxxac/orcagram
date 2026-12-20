import type { Logger } from '@orcagram/shared'
import type { Messenger } from './ports/messenger.js'

/**
 * Closes a prompt (agent picker, stop or bind prompt, …) once one of its buttons has done its job:
 * the prompt is deleted and `origin`, the message it was for, gets `emoji`. With no such message, or
 * when Telegram no longer lets the bot delete the prompt, the prompt shows `fallback` instead.
 */
export async function closePrompt(
  deps: { messenger: Messenger; logger: Logger },
  prompt: number | null,
  origin: number | null,
  emoji: string,
  fallback: string,
): Promise<void> {
  const { messenger, logger } = deps
  if (origin !== null)
    await messenger.react(origin, emoji).catch((err) => logger.debug('reaction failed', { origin, err }))
  if (prompt === null) return
  if (origin !== null) {
    try {
      await messenger.deleteMessage(prompt)
      return
    } catch (err) {
      logger.debug('could not delete the prompt; showing the outcome in it', { prompt, err })
    }
  }
  await messenger
    .editText(prompt, { markdown: fallback, buttons: [] })
    .catch((err) => logger.debug('prompt edit failed', { prompt, err }))
}
