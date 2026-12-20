import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Engine, type InboundEvent, MemoryStore, parseConfig } from '@orcagram/core'
import { MockAgentHost, MockMessenger, type SentMessage } from '@orcagram/core/testing'
import { silentLogger, sleep } from '@orcagram/shared'
import { c, out } from '../ui.js'

/**
 * A scripted tour without tokens: a pretend Orca with three agents and a pretend Telegram group,
 * driven by the real engine. Shows what lands in Telegram and what is typed into terminals.
 */
export async function runDemo(opts: { locale: 'en' | 'ru'; fast: boolean }): Promise<void> {
  const host = new MockAgentHost()
  const messenger = new MockMessenger()
  // A throwaway data folder, laid out like the real one: the inbox lives inside it.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-demo-'))
  const inboxDir = path.join(home, 'inbox')
  const engine = new Engine({
    host,
    messenger,
    store: new MemoryStore(),
    logger: silentLogger,
    orcagramHome: home,
    inboxDir,
    config: parseConfig({
      locale: opts.locale,
      telegram: { chatId: messenger.chatId, ownerIds: [messenger.ownerId] },
      dashboard: { enabled: false },
    }),
  })
  const pause = () => (opts.fast ? Promise.resolve() : sleep(700))
  let shown = 0
  const topic = (m: SentMessage) =>
    m.threadId === null ? 'General' : (messenger.threads.get(m.threadId)?.title ?? '?')
  const showNew = () => {
    const all = messenger.sent()
    for (const m of all.slice(shown)) {
      out(c.blue(`┌─ Telegram · ${topic(m)}${m.silent ? ' · 🔕' : ''}`))
      for (const line of m.markdown.split('\n')) out(`${c.blue('│')} ${line}`)
      const buttons = m.buttons.flat().map((b) => `[${b.text}]`)
      if (buttons.length) out(`${c.blue('│')} ${c.cyan(buttons.join(' '))}`)
      out(c.blue('└─'))
    }
    shown = all.length
  }
  let typed = 0
  const showTyped = () => {
    for (const d of host.delivered.slice(typed)) {
      const s = host.sessions.get(d.sessionId)
      out(c.green(`⌨  typed into ${s?.agentType} (${s?.branch}): `) + JSON.stringify(d.text))
    }
    typed = host.delivered.length
  }
  const user = async (label: string, event: InboundEvent) => {
    out(c.yellow(`\n👩 ${label}`))
    engine.dispatch(event)
    await engine.settle()
    showNew()
    showTyped()
    await pause()
  }
  const narrate = async (text: string) => {
    out(c.bold(`\n▸ ${text}`))
    await pause()
  }

  try {
    host.addProject('github:acme/shop', 'shop')
    host.addProject('github:acme/blog', 'blog')
    const claude = host.addSession({
      agentType: 'claude',
      projectId: 'github:acme/shop',
      branch: 'feature/stripe',
    })
    host.addSession({ agentType: 'codex', projectId: 'github:acme/shop', branch: 'main' })
    const codex = host.addSession({ agentType: 'codex', projectId: 'github:acme/blog', branch: 'main' })
    const caller = (s: typeof claude) => ({ env: { ORCA_PANE_KEY: s.terminal!.paneKey }, cwd: '/work' })

    await narrate('Orca has two projects; Orcagram creates a topic for each')
    await engine.sync()
    await engine.tick()
    out([...messenger.threads.values()].map((t) => `   # ${t.title}`).join('\n'))

    await narrate('Claude (shop, feature/stripe) needs a decision and asks')
    const asked = await engine.ask({
      question: 'Stripe Checkout or Payment Element for the new flow?',
      options: [
        { label: 'Checkout', value: 'Use Stripe Checkout' },
        { label: 'Payment Element', value: 'Use the Payment Element' },
      ],
      caller: caller(claude),
    })
    showNew()

    await narrate('Codex (blog) finishes a deploy')
    const done = await engine.notify({
      type: 'success',
      title: 'Blog deployed',
      message: 'Production is on `v2.4.0`, all checks green.',
      caller: caller(codex),
    })
    showNew()

    await user('asks "Who is waiting for me?"', messenger.userMessage({ text: '/waiting' }))
    const button = messenger.findButton((b) => b.text === 'Checkout')
    await user('taps [Checkout] under Claude’s question', messenger.press(button.message, button.button))
    const reply = await engine.getReply(asked.questionId, 0)
    out(c.green(`↩  ask_user returns to Claude: ${JSON.stringify(reply.answer?.text)}`))

    const blog = messenger.threads.get(done.threadId!)!
    await user(
      'replies to the deploy message',
      messenger.userMessage({
        threadId: blog.id,
        replyTo: done.messageIds[0],
        text: 'Great, now regenerate the sitemap',
      }),
    )

    await narrate('Codex exits; its terminal is a plain shell now')
    host.endSession(codex.sessionId)
    await engine.tick()
    await user(
      'replies to the old message again',
      messenger.userMessage({
        threadId: blog.id,
        replyTo: done.messageIds[0],
        text: 'and ping me when done',
      }),
    )
    out(c.dim('   Nothing was typed into the shell.'))
  } finally {
    await engine.stop()
    fs.rmSync(home, { recursive: true, force: true })
  }
}
