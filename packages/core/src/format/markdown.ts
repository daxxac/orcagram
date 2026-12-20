/** Helpers for composing CommonMark from untrusted plain text (names, branches, titles). */

const ESCAPABLE = /[\\`*_{}[\]()#+\-.!|<>~=]/g

/** Escapes plain text so it renders literally inside Markdown. */
export function mdEscape(text: string): string {
  return text.replace(ESCAPABLE, (c) => `\\${c}`)
}

/** Inline code span that survives backticks inside the text. */
export function mdCode(text: string): string {
  const clean = text.replace(/\n/g, ' ')
  const longest = Math.max(0, ...(clean.match(/`+/g) ?? []).map((m) => m.length))
  const fence = '`'.repeat(longest + 1)
  const pad = clean.startsWith('`') || clean.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${clean}${pad}${fence}`
}

/** Fenced code block that survives backtick fences inside the text. */
export function mdCodeBlock(text: string, language = ''): string {
  const longest = Math.max(2, ...(text.match(/`{3,}/g) ?? []).map((m) => m.length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}${language}\n${text.replace(/\n+$/, '')}\n${fence}`
}

export function mdLink(label: string, url: string): string {
  return `[${mdEscape(label)}](${url.replace(/[()\s]/g, (c) => encodeURIComponent(c))})`
}

/** One-line plain snippet of Markdown-ish text (for "Re: …" prefixes and lists). */
export function plainSnippet(text: string, max = 80): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_#>~|]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= max) return plain
  return `${plain.slice(0, max - 1).trimEnd()}…`
}
