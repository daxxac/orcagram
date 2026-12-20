import { OrcagramError } from '@orcagram/shared'
import { GrammyError, HttpError } from 'grammy'

const NOT_FOUND = [
  'message to edit not found',
  'message to delete not found',
  'message_id_invalid',
  'message to react not found',
  'message to pin not found',
  'message thread not found',
  'topic_deleted',
  'topic_id_invalid',
  'thread not found',
]

export function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && /message is not modified/i.test(err.description)
}

export function isParseError(err: unknown): boolean {
  return (
    err instanceof GrammyError &&
    err.error_code === 400 &&
    /can't parse entities|unsupported start tag|can't find end tag/i.test(err.description)
  )
}

export function isConflict(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 409
}

/** Translates Bot API failures into Orcagram errors (never includes the token). */
export function toOrcagramError(err: unknown, action: string): OrcagramError {
  if (err instanceof OrcagramError) return err
  if (err instanceof GrammyError) {
    const description = err.description
    const lower = description.toLowerCase()
    if (err.error_code === 400 && NOT_FOUND.some((s) => lower.includes(s)))
      return new OrcagramError('not_found', `Telegram: ${description}`, { action })
    if (err.error_code === 401)
      return new OrcagramError('unauthorized', 'Telegram rejected the bot token (401)', { action })
    if (err.error_code === 403) return new OrcagramError('forbidden', `Telegram: ${description}`, { action })
    if (err.error_code === 409) return new OrcagramError('conflict', `Telegram: ${description}`, { action })
    if (err.error_code === 429)
      return new OrcagramError('rate_limited', `Telegram: ${description}`, {
        action,
        retryAfter: err.parameters.retry_after ?? null,
      })
    if (err.error_code === 413 || /too big|too large/i.test(description))
      return new OrcagramError('too_large', `Telegram: ${description}`, { action })
    return new OrcagramError('messenger_error', `Telegram: ${description}`, { action, code: err.error_code })
  }
  if (err instanceof HttpError) {
    return new OrcagramError('messenger_error', `Network error talking to Telegram: ${err.message}`, {
      action,
    })
  }
  return new OrcagramError('messenger_error', err instanceof Error ? err.message : String(err), { action })
}
