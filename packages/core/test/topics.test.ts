import { describe, expect, it } from 'vitest'
import { pickEmoji, topicTitle } from '../src/index.js'
import { createHarness } from './harness.js'

describe('topics', () => {
  it('tells apart projects with the same name', async () => {
    const h = createHarness({ topics: { emojis: false } })
    h.host.addProject('github:acme/app', 'app')
    h.host.addProject('github:other/app', 'app')
    await h.engine.sync()
    expect([...h.messenger.threads.values()].map((t) => t.title).sort()).toEqual([
      'app (acme)',
      'app (other)',
    ])
  })

  it('follows project renames until the user renames the topic by hand', async () => {
    const h = createHarness({ topics: { emojis: false } })
    const project = h.host.addProject('repo:1', 'alpha')
    await h.engine.sync()
    const thread = h.threadOf('repo:1')

    project.name = 'beta'
    await h.engine.sync()
    expect(h.messenger.threads.get(thread)!.title).toBe('beta')

    await h.send({
      kind: 'thread_renamed',
      updateId: 9001,
      chatId: h.messenger.chatId,
      threadId: thread,
      from: { id: h.messenger.ownerId, isBot: false },
      messageId: 5,
      title: 'My name',
    })
    h.messenger.threads.get(thread)!.title = 'My name'
    project.name = 'gamma'
    await h.engine.sync()
    expect(h.messenger.threads.get(thread)!.title).toBe('My name')
  })

  it('keeps the topic of a removed project', async () => {
    const h = createHarness()
    h.host.addProject('repo:1', 'alpha')
    h.host.addProject('repo:2', 'beta')
    await h.engine.sync()
    h.host.removeProject('repo:1')
    const report = await h.engine.sync()
    expect(report.projectsRemoved).toEqual(['alpha'])
    expect(h.store.getProject('repo:1')).toMatchObject({ removed: true, threadId: expect.any(Number) })
    expect(h.messenger.threads.size).toBe(2)
  })

  it('applies rules: excluded projects get no topic, general ones post to General', async () => {
    const h = createHarness({
      topics: {
        rules: [
          { match: 'github:employer/*', mode: 'off' },
          { match: 'scratch-*', mode: 'general' },
        ],
      },
    })
    h.host.addProject('github:employer/secret', 'secret')
    h.host.addProject('repo:9', 'scratch-notes')
    h.host.addProject('repo:10', 'mine')
    await h.engine.sync()
    expect(h.messenger.threads.size).toBe(1)

    await expect(h.engine.notify({ message: 'x', project: 'secret' })).rejects.toMatchObject({
      code: 'forbidden',
    })
    const general = await h.engine.notify({ message: 'note', project: 'scratch-notes' })
    expect(general.threadId).toBeNull()
    expect(h.messenger.last(null).markdown).toContain('scratch\\-notes')
  })

  it('creates topics on demand when configured', async () => {
    const h = createHarness({ topics: { create: 'on-demand' } })
    h.host.addProject('repo:1', 'alpha')
    await h.engine.sync()
    expect(h.messenger.threads.size).toBe(0)
    await h.engine.notify({ message: 'hi', project: 'alpha' })
    expect(h.messenger.threads.size).toBe(1)
  })

  it('creates one topic when several agents of a new project notify at once', async () => {
    const h = createHarness({ topics: { create: 'on-demand' } })
    h.host.addProject('repo:1', 'alpha')
    await h.engine.sync()
    await Promise.all([
      h.engine.notify({ message: 'one', project: 'alpha' }),
      h.engine.notify({ message: 'two', project: 'alpha' }),
      h.engine.notify({ message: 'three', project: 'alpha' }),
    ])
    expect(h.messenger.threads.size).toBe(1)
    const [thread] = [...h.messenger.threads.keys()]
    expect(h.messenger.sent(thread).map((m) => m.markdown.split('\n').pop())).toEqual(['one', 'two', 'three'])
  })

  it('creates one topic when a sync and a message race for a new project', async () => {
    const h = createHarness()
    h.host.addProject('repo:1', 'alpha')
    await Promise.all([h.engine.sync(), h.engine.notify({ message: 'hi', project: 'alpha' })])
    expect(h.messenger.threads.size).toBe(1)
  })

  it('waits out Telegram flood control instead of hammering it, then finishes the topics', async () => {
    const h = createHarness()
    for (const name of ['a', 'b', 'c', 'd', 'e']) h.host.addProject(`repo:${name}`, name)
    h.messenger.threadLimit = { max: 2, retryAfterSec: 40 }
    const first = await h.engine.sync()
    expect(first.topicsCreated).toHaveLength(2)
    expect(first.errors).toEqual([])
    expect(first.skipped.map((x) => x.reason)).toEqual(
      Array(3).fill('Telegram rate limit; continues shortly'),
    )
    // One refused call: the rest of the sync did not knock again.
    expect(h.messenger.refusedThreads).toBe(1)

    // Still inside the window: a message for a project without a topic does not call Telegram.
    await expect(h.engine.notify({ message: 'hi', project: 'e' })).rejects.toMatchObject({
      code: 'rate_limited',
    })
    expect(h.messenger.refusedThreads).toBe(1)

    h.clock.advance(41_000)
    h.messenger.threadLimit = null
    const second = await h.engine.sync()
    expect(second.topicsCreated).toHaveLength(3)
    expect(h.messenger.threads.size).toBe(5)
  })

  it('never mass-removes projects when the host lists nothing', async () => {
    const h = createHarness()
    h.host.addProject('repo:1', 'alpha')
    await h.engine.sync()
    h.host.removeProject('repo:1')
    await h.engine.sync()
    expect(h.store.getProject('repo:1')?.removed).toBe(false)
  })

  it('binds a topic by hand with /bind', async () => {
    const h = createHarness({ topics: { create: 'on-demand' } })
    h.host.addProject('repo:1', 'alpha')
    await h.engine.sync()
    const manual = await h.messenger.createThread('Alpha work', 0)
    await h.send(h.messenger.userMessage({ threadId: manual, text: '/bind alpha' }))
    expect(h.store.getProject('repo:1')).toMatchObject({ threadId: manual, topicTitleLocked: true })
  })
})

describe('topic titles', () => {
  it('picks emojis from generic words and falls back deterministically', () => {
    expect(pickEmoji('x', 'garmin-watch-face')).toBe('⌚')
    expect(pickEmoji('repo:abc', 'zzz')).toBe(pickEmoji('repo:abc', 'zzz'))
  })

  it('stays within Telegram limits', () => {
    const title = topicTitle({
      project: { id: 'a', name: 'x'.repeat(300), paths: [] },
      emoji: '🔷',
      duplicateName: false,
      useEmoji: true,
    })
    expect(title.length).toBeLessThanOrEqual(128)
  })
})
