/**
 * Secret redaction for logs, diagnostics and terminal snapshots sent to Telegram.
 *
 * Two layers: exact values registered at runtime (the bot token, the local API token, …) and
 * well-known token shapes. Redaction is applied to every log line and to `/screen` output.
 */

const REDACTED = '‹redacted›'

const registered = new Set<string>()

/** Registers an exact secret value (≥ 8 chars) so every later redaction hides it. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= 8) registered.add(value)
}

export function clearRegisteredSecrets(): void {
  registered.clear()
}

interface Rule {
  pattern: RegExp
  replace: string | ((match: string, ...groups: string[]) => string)
}

/*
 * Every rule runs in linear time on any input, since snapshots and logs can be large and are
 * partly controlled by others. A rule that may scan a long run and then fail (the URL and JWT
 * rules) starts only where a run of its own characters starts, by a lookbehind for that class:
 * otherwise each position inside the run would start a scan to its end, which is quadratic. A
 * token rule whose unbounded tail ends the match cannot fail after its prefix, so it scans each
 * run once anyway.
 */
const RULES: Rule[] = [
  // PEM private keys. A block without its END line (a cut-off snapshot) runs to the next BEGIN or
  // to the end of the text; the body never crosses a BEGIN, so no block is scanned twice.
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?(?:-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----|(?=-----BEGIN )|$)/g,
    replace: REDACTED,
  },
  // Credentials in a URL: scheme://user:password@host keeps the user name and hides the password,
  // up to the last `@` of the authority (a password may contain `@`). Quotes, angle brackets and
  // commas end a URL in quoted lists and markup, so they end the authority too.
  {
    pattern: /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/?#@"'<>,]*):[^\s/?#"'<>,]+@/gi,
    replace: (_m, prefix) => `${prefix}:***@`,
  },
  // JSON Web Tokens: base64url header and payload (both JSON objects, so `eyJ…`) and a signature
  {
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
    replace: REDACTED,
  },
  // Telegram bot tokens, bare or inside a Bot API URL (`/bot<token>/`)
  { pattern: /\b(bot)?\d{6,12}:[A-Za-z0-9_-]{30,}/g, replace: (_m, bot) => `${bot ?? ''}${REDACTED}` },
  // Authorization headers
  {
    pattern: /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replace: (_m, scheme) => `${scheme} ${REDACTED}`,
  },
  // Vendor key shapes
  { pattern: /(?<![A-Za-z0-9_])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g, replace: REDACTED },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replace: REDACTED },
  { pattern: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g, replace: REDACTED },
  // Slack: bot, user, app, refresh, config tokens (`xoxb-`, `xoxp-`, `xoxe.xoxp-`, …)
  { pattern: /(?<![A-Za-z0-9_])xox[a-z](?:\.xox[a-z])?-[A-Za-z0-9-]{10,}/g, replace: REDACTED },
  // AWS access key ids, long-term (AKIA) and temporary (ASIA)
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: REDACTED },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: REDACTED },
  { pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, replace: REDACTED },
  { pattern: /\bwhsec_[A-Za-z0-9]{16,}/g, replace: REDACTED },
  // Orca dispatch capabilities (Orca hides them in transcripts, not in an agent's last message)
  { pattern: /(?<![A-Za-z0-9_])dcap_[A-Za-z0-9_-]{20,}/g, replace: REDACTED },
]

/** `NAME=value`, `NAME: value`, `"NAME": "value"`, `X-Api-Key: value`: a name and its separator. */
const NAMED = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(["']?\s*[:=]\s*)/g
/** A name that says its value is a credential. */
const CREDENTIAL_NAME =
  /TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|CREDENTIALS?/i
/**
 * The value after a credential's separator: quoted, or up to whitespace or a quote (a `,` or `;`
 * may be part of a password, so it is hidden along with the rest).
 */
const NAMED_VALUE = /"[^"\n]*"|'[^'\n]*'|[^\s"']+/y

/**
 * Hides the values of credential-like names, in env files, YAML, JSON and code alike. Names are
 * matched whole and checked afterwards (so names of any length work), and the value is consumed
 * only for a credential: after any other name the scan resumes right behind its separator, so a
 * credential inside that value (`opts: password=…`) is still found. Each character is read a
 * bounded number of times.
 */
function redactNamedValues(input: string): string {
  let out = ''
  let copied = 0
  NAMED.lastIndex = 0
  for (let m = NAMED.exec(input); m; m = NAMED.exec(input)) {
    if (!CREDENTIAL_NAME.test(m[1]!)) continue
    NAMED_VALUE.lastIndex = NAMED.lastIndex
    if (!NAMED_VALUE.exec(input)) continue
    out += `${input.slice(copied, NAMED.lastIndex)}${REDACTED}`
    copied = NAMED.lastIndex = NAMED_VALUE.lastIndex
  }
  return out + input.slice(copied)
}

export function redactSecrets(input: string): string {
  if (!input) return input
  let out = input
  for (const secret of registered) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED)
  }
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0
    out = out.replace(rule.pattern, rule.replace as never)
  }
  return redactNamedValues(out)
}

/** Deeply redacts strings inside a JSON-like value (for structured log fields). */
export function redactValue<T>(value: T, depth = 0): T {
  if (depth > 6) return value
  if (typeof value === 'string') return redactSecrets(value) as T
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /token|secret|password|authorization|api[-_]?key/i.test(k)
        ? REDACTED
        : redactValue(v, depth + 1)
    }
    return out as T
  }
  return value
}
