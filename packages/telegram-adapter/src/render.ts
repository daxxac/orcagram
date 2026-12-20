import { marked, type Token, type Tokens } from 'marked'

/**
 * CommonMark → Telegram HTML. Telegram understands a small tag set (b, i, s, u, code, pre, a,
 * blockquote); everything else is flattened into text. Raw HTML in the input is shown literally.
 */

export const TELEGRAM_TEXT_LIMIT = 4096
export const TELEGRAM_CAPTION_LIMIT = 1024

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;')
}

const SAFE_URL = /^(https?:|tg:|mailto:)/i

function link(href: string, inner: string): string {
  return SAFE_URL.test(href) ? `<a href="${escapeAttr(href)}">${inner}</a>` : inner
}

function renderInline(tokens: readonly Token[] | undefined): string {
  if (!tokens) return ''
  let out = ''
  for (const t of tokens) {
    switch (t.type) {
      case 'text': {
        const text = t as Tokens.Text
        out += text.tokens ? renderInline(text.tokens) : escapeHtml(text.text)
        break
      }
      case 'escape':
        out += escapeHtml((t as Tokens.Escape).text)
        break
      case 'strong':
        out += `<b>${renderInline((t as Tokens.Strong).tokens)}</b>`
        break
      case 'em':
        out += `<i>${renderInline((t as Tokens.Em).tokens)}</i>`
        break
      case 'del':
        out += `<s>${renderInline((t as Tokens.Del).tokens)}</s>`
        break
      case 'codespan':
        out += `<code>${escapeHtml((t as Tokens.Codespan).text)}</code>`
        break
      case 'br':
        out += '\n'
        break
      case 'link': {
        const l = t as Tokens.Link
        out += link(l.href, renderInline(l.tokens))
        break
      }
      case 'image': {
        const img = t as Tokens.Image
        out += link(img.href, escapeHtml(img.text || img.href))
        break
      }
      case 'checkbox':
        out += (t as Tokens.Checkbox).checked ? '☑ ' : '☐ '
        break
      case 'html':
        out += escapeHtml((t as Tokens.HTML).text)
        break
      default: {
        const generic = t as Tokens.Generic
        out += generic.tokens
          ? renderInline(generic.tokens)
          : escapeHtml(String(generic.text ?? generic.raw ?? ''))
      }
    }
  }
  return out
}

function renderList(list: Tokens.List, depth: number): string {
  const lines: string[] = []
  const start = typeof list.start === 'number' ? list.start : 1
  list.items.forEach((item, i) => {
    const bullet = list.ordered ? `${start + i}.` : '•'
    const indent = '   '.repeat(depth)
    const parts: string[] = []
    const nested: string[] = []
    for (const child of item.tokens) {
      if (child.type === 'list') nested.push(renderList(child as Tokens.List, depth + 1))
      else if (child.type === 'checkbox') parts.push((child as Tokens.Checkbox).checked ? '☑' : '☐')
      else parts.push(renderBlock(child, depth + 1).trim())
    }
    lines.push(`${indent}${bullet} ${parts.filter(Boolean).join(' ')}`)
    lines.push(...nested)
  })
  return lines.join('\n')
}

function renderTable(table: Tokens.Table): string {
  const cell = (c: Tokens.TableCell) => c.text.replace(/\s+/g, ' ').trim()
  const rows = [table.header.map(cell), ...table.rows.map((r) => r.map(cell))]
  const widths = rows[0]!.map((_, col) => Math.min(24, Math.max(...rows.map((r) => (r[col] ?? '').length))))
  const fmt = (r: string[]) =>
    r
      .map((v, col) =>
        v.length > widths[col]! ? `${v.slice(0, widths[col]! - 1)}…` : v.padEnd(widths[col]!),
      )
      .join(' │ ')
      .trimEnd()
  const lines = [fmt(rows[0]!), widths.map((w) => '─'.repeat(w)).join('─┼─'), ...rows.slice(1).map(fmt)]
  return `<pre>${escapeHtml(lines.join('\n'))}</pre>`
}

function renderBlock(t: Token, depth = 0): string {
  switch (t.type) {
    case 'paragraph':
      return renderInline((t as Tokens.Paragraph).tokens)
    case 'text': {
      const text = t as Tokens.Text
      return text.tokens ? renderInline(text.tokens) : escapeHtml(text.text)
    }
    case 'heading':
      return `<b>${renderInline((t as Tokens.Heading).tokens)}</b>`
    case 'code': {
      const code = t as Tokens.Code
      const lang = code.lang?.trim().split(/\s+/)[0]
      const cls = lang && /^[\w+#.-]{1,32}$/.test(lang) ? ` class="language-${escapeAttr(lang)}"` : ''
      return `<pre><code${cls}>${escapeHtml(code.text)}</code></pre>`
    }
    case 'blockquote': {
      const inner = (t as Tokens.Blockquote).tokens.map((c) => renderBlock(c, depth)).filter(Boolean)
      return `<blockquote>${inner.join('\n\n')}</blockquote>`
    }
    case 'list':
      return renderList(t as Tokens.List, depth)
    case 'table':
      return renderTable(t as Tokens.Table)
    case 'hr':
      return '──────────'
    case 'html':
      return escapeHtml((t as Tokens.HTML).text.trimEnd())
    case 'space':
    case 'def':
      return ''
    default: {
      const generic = t as Tokens.Generic
      return generic.tokens ? renderInline(generic.tokens) : escapeHtml(String(generic.text ?? ''))
    }
  }
}

/** Renders Markdown into top-level HTML blocks (paragraphs, lists, code blocks, …). */
export function renderBlocks(markdown: string): string[] {
  return marked
    .lexer(markdown, { gfm: true, breaks: true })
    .map((t) => renderBlock(t))
    .filter((html) => html.trim().length > 0)
}

export function markdownToHtml(markdown: string): string {
  return renderBlocks(markdown).join('\n\n')
}

const TOKEN =
  /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>|&(?:lt|gt|amp|quot|#\d+);|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/g

/** Text length as Telegram counts it (UTF-16 units of the text without markup). */
export function visibleLength(html: string): number {
  let n = 0
  for (const m of html.matchAll(TOKEN)) {
    if (m[2]) continue
    n += m[0].startsWith('&') ? 1 : m[0].length
  }
  return n
}

function tagName(tag: string): string {
  return (/^<\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag)?.[1] ?? '').toLowerCase()
}

function closeAll(open: readonly string[]): string {
  return [...open]
    .reverse()
    .map((t) => `</${tagName(t)}>`)
    .join('')
}

/**
 * Splits HTML into pieces of at most `limit` visible characters, preferring line breaks. Tags open
 * at a cut are closed and reopened in the next piece, so every piece is valid on its own.
 */
export function splitHtml(html: string, limit: number): string[] {
  const chunks: string[] = []
  const stack: string[] = []
  let current = ''
  let visible = 0
  let cut: { index: number; stack: string[]; visible: number } | null = null
  for (const m of html.matchAll(TOKEN)) {
    const tok = m[0]
    if (m[2]) {
      if (m[1]) {
        const names = stack.map(tagName)
        const idx = names.lastIndexOf(m[2].toLowerCase())
        if (idx >= 0) stack.splice(idx, 1)
      } else stack.push(tok)
      current += tok
      continue
    }
    const units = tok.startsWith('&') ? 1 : tok.length
    if (visible + units > limit) {
      if (cut && cut.visible > limit / 2) {
        const tail = current.slice(cut.index + 1)
        chunks.push(current.slice(0, cut.index) + closeAll(cut.stack))
        current = cut.stack.join('') + tail
        visible -= cut.visible + 1
      } else {
        chunks.push(current + closeAll(stack))
        current = stack.join('')
        visible = 0
      }
      cut = null
    }
    if (tok === '\n') cut = { index: current.length, stack: [...stack], visible }
    current += tok
    visible += units
  }
  if (visibleLength(current) > 0) chunks.push(current)
  return chunks
}

/** Markdown → message-sized HTML chunks, split between blocks where possible. */
export function renderChunks(markdown: string, limit = TELEGRAM_TEXT_LIMIT): string[] {
  const chunks: string[] = []
  let current = ''
  for (const block of renderBlocks(markdown)) {
    const candidate = current ? `${current}\n\n${block}` : block
    if (visibleLength(candidate) <= limit) {
      current = candidate
      continue
    }
    if (current) chunks.push(current)
    if (visibleLength(block) <= limit) {
      current = block
      continue
    }
    const parts = splitHtml(block, limit)
    chunks.push(...parts.slice(0, -1))
    current = parts.at(-1) ?? ''
  }
  if (current) chunks.push(current)
  return chunks
}
