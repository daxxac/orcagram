export type ErrorCode =
  | 'not_configured'
  | 'daemon_unreachable'
  | 'incompatible_api'
  | 'unauthorized'
  | 'forbidden'
  | 'invalid_request'
  | 'not_found'
  | 'conflict'
  | 'session_ended'
  | 'session_unavailable'
  | 'host_unavailable'
  | 'messenger_error'
  | 'unsupported'
  | 'timeout'
  | 'rate_limited'
  | 'too_large'
  | 'internal'

const HTTP_STATUS: Record<ErrorCode, number> = {
  not_configured: 503,
  daemon_unreachable: 503,
  incompatible_api: 426,
  unauthorized: 401,
  forbidden: 403,
  invalid_request: 400,
  not_found: 404,
  conflict: 409,
  session_ended: 410,
  session_unavailable: 409,
  host_unavailable: 503,
  messenger_error: 502,
  unsupported: 501,
  timeout: 504,
  rate_limited: 429,
  too_large: 413,
  internal: 500,
}

export class OrcagramError extends Error {
  readonly code: ErrorCode
  readonly details: Record<string, unknown> | undefined

  constructor(
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'OrcagramError'
    this.code = code
    this.details = details
  }

  get httpStatus(): number {
    return HTTP_STATUS[this.code]
  }

  toJSON(): { code: ErrorCode; message: string; details?: Record<string, unknown> } {
    return this.details
      ? { code: this.code, message: this.message, details: this.details }
      : { code: this.code, message: this.message }
  }
}

export function isOrcagramError(err: unknown, code?: ErrorCode): err is OrcagramError {
  return err instanceof OrcagramError && (code === undefined || err.code === code)
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
