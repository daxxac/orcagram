import { describe, expect, it } from 'vitest'
import { markdownToHtml, renderChunks, splitHtml, visibleLength } from '../src/render.js'

function balanced(html: string): boolean {
  const stack: string[] = []
  for (const m of html.matchAll(/<(\/?)([a-z-]+)[^>]*>/g)) {
    if (m[1]) {
      if (stack.pop() !== m[2]) return false
    } else stack.push(m[2]!)
  }
  return stack.length === 0
}

describe('markdown → Telegram HTML', () => {
  it('renders the notification card format', () => {
    const html = markdownToHtml(
      '🟣 **Claude Code** · `feature/stripe`\n❓ **Decision needed** — Payments\n\n_Reply_',
    )
    expect(html).toBe(
      '🟣 <b>Claude Code</b> · <code>feature/stripe</code>\n❓ <b>Decision needed</b> — Payments\n\n<i>Reply</i>',
    )
  })

  it('escapes HTML and keeps raw tags literal', () => {
    expect(markdownToHtml('a <b>x</b> & `<i>`')).toBe('a &lt;b&gt;x&lt;/b&gt; &amp; <code>&lt;i&gt;</code>')
  })

  it('renders code blocks with a language', () => {
    expect(markdownToHtml('```ts\nconst a = 1 < 2\n```')).toBe(
      '<pre><code class="language-ts">const a = 1 &lt; 2</code></pre>',
    )
  })

  it('keeps only safe links', () => {
    expect(markdownToHtml('[ok](https://x.y/?a=1&b="2") [bad](javascript:alert(1))')).toBe(
      '<a href="https://x.y/?a=1&amp;b=&quot;2&quot;">ok</a> bad',
    )
  })

  it('renders lists, task lists, quotes, headings and tables', () => {
    const html = markdownToHtml(
      '# Title\n\n- one\n- [x] two\n  1. nested\n\n> **quoted**\n\n| a | b |\n|---|---|\n| 1 | 2 |',
    )
    expect(html).toContain('<b>Title</b>')
    expect(html).toContain('• one')
    expect(html).toContain('• ☑ two')
    expect(html).toContain('   1. nested')
    expect(html).toContain('<blockquote><b>quoted</b></blockquote>')
    expect(html).toContain('<pre>a │ b\n──┼──\n1 │ 2</pre>')
  })

  it('keeps single newlines as line breaks', () => {
    expect(markdownToHtml('line one\nline two')).toBe('line one\nline two')
  })

  it('unescapes Markdown escapes', () => {
    expect(markdownToHtml('feature\\-x \\*not bold\\*')).toBe('feature-x *not bold*')
  })
})

describe('splitting long messages', () => {
  it('splits between blocks when possible', () => {
    const short = 'word '.repeat(300).trim()
    const long = 'word '.repeat(500).trim()
    // 1499 + 1499 fit together; the 2499-character paragraph starts a new message whole.
    const chunks = renderChunks(`${short}\n\n${short}\n\n${long}`, 4096)
    expect(chunks).toEqual([`${short}\n\n${short}`, long])
  })

  it('splits a huge code block into valid code blocks', () => {
    const code = Array.from({ length: 800 }, (_, i) => `line ${i} <tag> & stuff`).join('\n')
    const chunks = renderChunks(`\`\`\`\n${code}\n\`\`\``)
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) {
      expect(visibleLength(c)).toBeLessThanOrEqual(4096)
      expect(balanced(c)).toBe(true)
      expect(c.startsWith('<pre><code>')).toBe(true)
    }
    const rejoined = chunks.map((c) => c.replace(/<[^>]+>/g, '')).join('\n')
    expect(rejoined.split('\n')).toHaveLength(800)
  })

  it('never splits a surrogate pair', () => {
    const text = '😀'.repeat(3000)
    for (const c of splitHtml(text, 4096)) expect(c).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
  })

  it('counts entities as one character', () => {
    expect(visibleLength('<b>a &amp; b</b>')).toBe(5)
  })
})
