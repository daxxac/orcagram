import { isDeepStrictEqual } from 'node:util'
import { parse, stringify, TomlError } from 'smol-toml'

/**
 * Orcagram's entry in Codex's `config.toml`: the `[mcp_servers.orcagram]` table and its subtables.
 * The file belongs to the person, so it is edited as text (their comments, order and formatting
 * stay) and every edit is checked by parsing: the result must hold exactly the old settings with
 * only Orcagram's table replaced. Anything else is refused, never written.
 */

export const CODEX_COMMENT =
  '# Added by `orcagram mcp install`: Telegram notifications and questions for the user.'

const OUR_TABLE = ['mcp_servers', 'orcagram'] as const

export interface CodexServer {
  command: string
  args: string[]
  /** Variables Codex forwards from its own environment. */
  env_vars: string[]
  /** Fixed variables (only ORCAGRAM_HOME; never a secret). */
  env?: Record<string, string>
}

export class CodexConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CodexConfigError'
  }
}

/** The text Orcagram writes for its server, with its comment line. */
export function codexBlock(server: CodexServer): string {
  const table: Record<string, unknown> = {
    command: server.command,
    args: server.args,
    env_vars: server.env_vars,
  }
  if (server.env && Object.keys(server.env).length > 0) table.env = server.env
  return `${CODEX_COMMENT}\n${stringify({ mcp_servers: { orcagram: table } }).trim()}\n`
}

function parseToml(text: string, what: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>
  } catch (err) {
    if (err instanceof TomlError)
      throw new CodexConfigError(
        `${what} is not valid TOML (line ${err.line}): ${err.message.split('\n')[0]}`,
      )
    throw err
  }
}

/** Orcagram's server as the file defines it now, or undefined. */
export function currentServer(toml: string): unknown {
  const servers = parseToml(toml, 'The Codex config').mcp_servers as Record<string, unknown> | undefined
  return servers?.orcagram
}

/** A TOML basic-string key's text: JSON's escapes plus TOML's `\UXXXXXXXX`. */
function basicString(body: string): string | null {
  const json = body.replace(/\\U([0-9A-Fa-f]{8})/g, (_m, hex: string) => {
    const cp = Number.parseInt(hex, 16)
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : `\\U${hex}`
  })
  try {
    return JSON.parse(`"${json}"`) as string
  } catch (err) {
    // An escape TOML itself would refuse: not a header Orcagram can read.
    if (err instanceof SyntaxError) return null
    throw err
  }
}

/** The key path of a table header line (`[a."b c".d]`, `[[x.y]]`), or null for any other line. */
export function headerPath(line: string): string[] | null {
  const m = /^\s*(\[\[?)(.*?)(\]\]?)\s*(#.*)?$/.exec(line)
  if (!m || m[1]!.length !== m[3]!.length) return null
  const parts: string[] = []
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y
  let rest = m[2]!
  while (rest.length > 0) {
    re.lastIndex = 0
    const k = re.exec(rest)
    if (!k) return null
    const key = k[1] !== undefined ? basicString(k[1]) : (k[2] ?? k[3]!)
    if (key === null) return null
    parts.push(key)
    rest = rest.slice(k[0].length)
    if (k[4] === '' && rest.length > 0) return null
  }
  return parts.length > 0 ? parts : null
}

type StringState = 'none' | 'mlBasic' | 'mlLiteral'

/** Where a line leaves the multi-line string state, scanning its strings and comment. */
function scanLine(line: string, start: StringState): StringState {
  let state: StringState | 'basic' | 'literal' = start
  let i = 0
  while (i < line.length) {
    const c = line[i]
    if (state === 'none') {
      if (c === '#') break
      if (line.startsWith('"""', i)) state = 'mlBasic'
      else if (line.startsWith("'''", i)) state = 'mlLiteral'
      else if (c === '"') state = 'basic'
      else if (c === "'") state = 'literal'
      i += state === 'mlBasic' || state === 'mlLiteral' ? 3 : 1
    } else if (c === '\\' && (state === 'basic' || state === 'mlBasic')) {
      i += 2 // an escaped character never ends the string
    } else if ((state === 'basic' && c === '"') || (state === 'literal' && c === "'")) {
      state = 'none'
      i += 1
    } else if (
      (state === 'mlBasic' && line.startsWith('"""', i)) ||
      (state === 'mlLiteral' && line.startsWith("'''", i))
    ) {
      state = 'none'
      i += 3
    } else i += 1
  }
  // A single-line string cannot continue on the next line.
  return state === 'basic' || state === 'literal' ? 'none' : state
}

/** Lines of `toml` with whether each one starts inside a multi-line string (and so is never a header). */
function codeLines(lines: readonly string[]): Array<{ text: string; inString: boolean }> {
  let state: StringState = 'none'
  return lines.map((text) => {
    const inString = state !== 'none'
    state = scanLine(text, state)
    return { text, inString }
  })
}

const isTrivia = (line: string) => /^\s*(#.*)?$/.test(line) && line.trim() !== CODEX_COMMENT

const ours = (path: string[]) => path[0] === OUR_TABLE[0] && path[1] === OUR_TABLE[1]

/** A parsed config without Orcagram's server (and without `mcp_servers` if nothing else is in it). */
function withoutOurs(doc: Record<string, unknown>): Record<string, unknown> {
  const { mcp_servers: servers, ...rest } = doc
  if (servers === undefined) return rest
  const { orcagram: _ours, ...others } = servers as Record<string, unknown>
  return Object.keys(others).length > 0 ? { ...rest, mcp_servers: others } : rest
}

/** `toml` with Orcagram's tables (and the comment line above them) replaced by `block`. */
export function withCodexBlock(toml: string, block: string): string {
  const before = parseToml(toml, 'The Codex config')
  // Written back with the file's own line endings.
  const eol = toml.includes('\r\n') ? '\r\n' : '\n'
  const kept: string[] = []
  let skipped: string[] | null = null
  let insertAt = -1
  // Comments and blank lines at the end of our table introduce what follows it: they stay.
  const keepTrailingTrivia = () => {
    if (!skipped) return
    let n = skipped.length
    while (n > 0 && isTrivia(skipped[n - 1]!)) n--
    kept.push(...skipped.slice(n))
    skipped = null
  }
  for (const { text, inString } of codeLines(toml.split(/\r?\n/))) {
    const path = inString ? null : headerPath(text)
    if (path && ours(path)) {
      if (skipped === null) {
        // Our comment line belongs to the table below it.
        if (kept.at(-1)?.trim() === CODEX_COMMENT) kept.pop()
        if (insertAt === -1) insertAt = kept.length
        skipped = []
      }
      continue
    }
    if (path) keepTrailingTrivia()
    if (skipped) skipped.push(text)
    else kept.push(text)
  }
  keepTrailingTrivia()
  const blockLines = block.trimEnd().split('\n')
  let lines: string[]
  if (insertAt === -1) {
    while (kept.length > 0 && kept.at(-1) === '') kept.pop()
    lines = kept.length > 0 ? [...kept, '', ...blockLines, ''] : [...blockLines, '']
  } else {
    const tail = kept.slice(insertAt)
    lines = [
      ...kept.slice(0, insertAt),
      ...blockLines,
      ...(tail.length > 0 && tail[0] !== '' ? [''] : []),
      ...tail,
    ]
    if (lines.at(-1) !== '') lines.push('')
  }
  const result = lines.join(eol)

  // The edit is right only if the file now says what it said before, with only our table changed.
  const unsafe = new CodexConfigError(
    'The Codex config defines mcp_servers.orcagram in a way Orcagram cannot edit safely (dotted keys or inline tables); change it by hand',
  )
  let after: Record<string, unknown>
  try {
    after = parse(result) as Record<string, unknown>
  } catch (err) {
    if (err instanceof TomlError) throw unsafe
    throw err
  }
  const same =
    isDeepStrictEqual(withoutOurs(after), withoutOurs(before)) &&
    isDeepStrictEqual((after.mcp_servers as Record<string, unknown>).orcagram, currentServer(block))
  if (!same) throw unsafe
  return result
}

/** The text of Orcagram's current tables, for showing what an update replaces. */
export function codexTableText(toml: string): string | null {
  const out: string[] = []
  let inside = false
  for (const { text, inString } of codeLines(toml.split(/\r?\n/))) {
    const path = inString ? null : headerPath(text)
    if (path) inside = ours(path)
    if (inside) out.push(text)
  }
  return out.length ? out.join('\n').trimEnd() : null
}
