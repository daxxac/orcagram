import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isOrcagramError, sha256 } from '@orcagram/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkOutboundFile,
  readOutboundFile,
  secretKind,
  TELEGRAM_UPLOAD_LIMIT,
} from '../src/files/outbound-policy.js'
import { callerOf, createHarness } from './harness.js'

let root: string
let project: string
let outside: string
let home: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-files-')))
  project = path.join(root, 'project')
  outside = path.join(root, 'elsewhere')
  home = path.join(root, 'home')
  for (const d of [project, outside, home, path.join(project, '.ssh')]) fs.mkdirSync(d, { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function write(file: string, content = 'x'): string {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

function within(child: string, parent: string): boolean {
  return !path.relative(fs.realpathSync(parent), fs.realpathSync(child)).startsWith('..')
}

function code(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (err) {
    return isOrcagramError(err) ? err.code : String(err)
  }
}

describe('outbound file policy', () => {
  const orcagram = () => ({
    home: path.join(home, '.orcagram'),
    inbox: path.join(home, '.orcagram', 'inbox'),
  })
  const scope = () => ({ projectPaths: [project], sharedRoots: [], homeDir: home, orcagram: orcagram() })

  it('sends files of the project and refuses files elsewhere', () => {
    const shot = write(path.join(project, 'shots', 'ui.png'))
    expect(checkOutboundFile(shot, scope())).toEqual({ path: shot, size: 1, digest: sha256('x') })
    expect(readOutboundFile(shot, scope())).toEqual({ path: shot, size: 1, data: Buffer.from('x') })
    expect(code(() => checkOutboundFile(write(path.join(outside, 'notes.txt')), scope()))).toBe('forbidden')
    expect(code(() => checkOutboundFile('shots/ui.png', scope()))).toBe('invalid_request')
    expect(code(() => checkOutboundFile(path.join(project, 'missing.png'), scope()))).toBe('invalid_request')
    expect(code(() => checkOutboundFile(project, scope()))).toBe('invalid_request')
  })

  it('follows symlinks before deciding', () => {
    const secret = write(path.join(outside, 'token.txt'))
    const link = path.join(project, 'innocent.txt')
    fs.symlinkSync(secret, link)
    expect(code(() => checkOutboundFile(link, scope()))).toBe('forbidden')
  })

  it('never sends credentials, even from inside the project', () => {
    for (const name of [
      '.env',
      '.env.production',
      'id_ed25519',
      'server.pem',
      'tls.key',
      'auth.json',
      '.npmrc',
    ]) {
      const file = write(path.join(project, name))
      expect([name, code(() => checkOutboundFile(file, scope()))]).toEqual([name, 'forbidden'])
    }
    expect(code(() => checkOutboundFile(write(path.join(project, '.ssh', 'config')), scope()))).toBe(
      'forbidden',
    )
    expect(checkOutboundFile(write(path.join(project, '.env.example')), scope()).size).toBe(1)
    expect(checkOutboundFile(write(path.join(project, 'id_ed25519.pub')), scope()).size).toBe(1)
  })

  it('treats the macOS keychain folder as secret', () => {
    expect(secretKind(path.join(home, 'Library', 'Keychains', 'login.keychain-db'), home)).toBe('keychain')
    expect(secretKind(path.join(home, 'Library', 'Keychains', 'x', 'y'), home)).toBe('keychain')
    expect(secretKind(path.join(home, 'Library', 'Caches', 'y.png'), home)).toBeNull()
  })

  it('allows shared folders such as temp', () => {
    const tmp = write(path.join(outside, 'report.pdf'))
    expect(checkOutboundFile(tmp, { ...scope(), sharedRoots: [outside] }).path).toBe(tmp)
  })
})

describe('notifications with files', () => {
  async function setup() {
    const h = createHarness()
    h.host.addProject('github:acme/shop', 'shop', project)
    const claude = h.host.addSession({
      agentType: 'claude',
      projectId: 'github:acme/shop',
      worktreePath: project,
    })
    await h.engine.sync()
    await h.engine.tick()
    return { h, claude }
  }

  it('posts nothing when a file may not be sent', async () => {
    const { h, claude } = await setup()
    const before = h.messenger.messages.size
    const err = await h.engine
      .notify({
        message: 'here you go',
        files: [{ path: write(path.join(project, '.env')) }],
        caller: callerOf(claude),
      })
      .catch((e: unknown) => e)
    expect(isOrcagramError(err, 'forbidden')).toBe(true)
    expect(h.messenger.messages.size).toBe(before)
  })

  it('treats the same path with new content as a new message', async () => {
    const { h, claude } = await setup()
    const shot = write(path.join(project, 'shot.png'), 'v1')
    const send = () =>
      h.engine.notify({ message: 'Screenshot', files: [{ path: shot }], caller: callerOf(claude) })
    const a = await send()
    const again = await send()
    expect(again.deduplicated).toBe(true)
    fs.writeFileSync(shot, 'v2')
    const b = await send()
    expect(b.deduplicated).toBe(false)
    expect(b.notificationId).not.toBe(a.notificationId)
  })

  it('never uploads a file swapped for a link to a secret after its check', async () => {
    const { h, claude } = await setup()
    const secret = write(path.join(outside, 'id_ed25519'), 'PRIVATE KEY')
    const shot = write(path.join(project, 'shot.txt'), 'harmless')
    // The agent swaps the file after it was checked, while the card's text goes out.
    const sendText = h.messenger.sendText.bind(h.messenger)
    h.messenger.sendText = async (threadId, message) => {
      fs.rmSync(shot)
      fs.symlinkSync(secret, shot)
      return sendText(threadId, message)
    }
    const res = await h.engine.notify({ message: 'Shot', files: [{ path: shot }], caller: callerOf(claude) })
    expect(h.messenger.sent().filter((m) => m.file)).toHaveLength(0)
    expect(res.warnings).toEqual([expect.stringContaining(`Could not upload ${shot}: Not sending`)])
  })

  it('reads each file only for its upload, and sends none that changed after its check', async () => {
    const { h, claude } = await setup()
    const first = write(path.join(project, 'a.txt'), 'first')
    const second = write(path.join(project, 'b.txt'), 'second')
    const release = h.messenger.holdUploads()
    const posting = h.engine.notify({
      message: 'Files',
      files: [{ path: first }, { path: second }],
      caller: callerOf(claude),
    })
    await vi.waitFor(() => expect(h.messenger.uploading).toBe(1))
    fs.writeFileSync(second, 'edited while the first file uploads')
    release()
    const res = await posting
    expect(h.messenger.sent().flatMap((m) => (m.file ? [m.file.data.toString()] : []))).toEqual(['first'])
    expect(res.warnings).toEqual([
      `Could not upload ${second}: it changed after it was checked. The message was posted without it.`,
    ])
  })

  it('uploads at most two files at a time, however many requests come in', async () => {
    const { h, claude } = await setup()
    const release = h.messenger.holdUploads()
    const posts = ['a', 'b', 'c'].map((name) =>
      h.engine.notify({
        message: `File ${name}`,
        files: [{ path: write(path.join(project, `${name}.txt`), name) }],
        caller: callerOf(claude),
      }),
    )
    await vi.waitFor(() => expect(h.messenger.uploading).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.messenger.uploading).toBe(2)
    release()
    await Promise.all(posts)
    expect(h.messenger.sent().filter((m) => m.file)).toHaveLength(3)
  })

  it('gives a duplicate that arrives during the uploads the outcome of the first, files included', async () => {
    const { h, claude } = await setup()
    const ok = write(path.join(project, 'ok.txt'))
    const bad = write(path.join(project, 'log.txt'))
    const sendFile = h.messenger.sendFile.bind(h.messenger)
    h.messenger.sendFile = async (threadId, file) => {
      if (file.name === 'log.txt') throw new Error('mock: upload failed')
      return sendFile(threadId, file)
    }
    const send = () =>
      h.engine.notify({ message: 'Logs', files: [{ path: ok }, { path: bad }], caller: callerOf(claude) })
    const release = h.messenger.holdUploads()
    const first = send()
    await vi.waitFor(() => expect(h.messenger.uploading).toBe(1))
    const second = send()
    release()
    const [a, b] = await Promise.all([first, second])
    expect(b).toMatchObject({ deduplicated: true, notificationId: a.notificationId })
    expect(b.messageIds).toEqual(a.messageIds)
    expect(b.messageIds).toHaveLength(2)
    expect(b.warnings).toEqual(a.warnings)
    expect(b.warnings).toHaveLength(1)
  })

  it('finishes a card cut short after its text parts, whatever files went out meanwhile', async () => {
    const { h, claude } = await setup()
    h.messenger.textLimit = 40
    h.messenger.failTextAfterParts = 1
    const res = await h.engine.notify({
      message: 'x'.repeat(200),
      files: [{ path: write(path.join(project, 'ok.txt')) }],
      caller: callerOf(claude),
    })
    expect(res.messageIds).toHaveLength(2) // one text part, one file
    const before = h.messenger.sent().length
    await h.engine.notifier.finishCard(
      res.notificationId,
      `${'A'.repeat(40)}${'B'.repeat(40)}${'C'.repeat(40)}`,
    )
    expect(
      h.messenger
        .sent()
        .slice(before)
        .map((m) => m.markdown),
    ).toEqual(['B'.repeat(40), 'C'.repeat(40)])
  })

  it('takes a button answer while the files are still uploading', async () => {
    const { h, claude } = await setup()
    const release = h.messenger.holdUploads()
    const posting = h.engine.notify({
      type: 'question',
      message: 'Pick one',
      actions: [{ label: 'A', value: 'a' }],
      files: [{ path: write(path.join(project, 'a.png')) }],
      caller: callerOf(claude),
    })
    await vi.waitFor(() => expect(h.messenger.uploading).toBe(1))
    const a = h.messenger.findButton((b) => b.text === 'A')
    await h.send(h.messenger.press(a.message, a.button))
    release()
    const sent = await posting
    const n = h.store.getNotification(sent.notificationId)!
    expect(n.status).toBe('answered')
    expect(n.answer).toMatchObject({ text: 'a', source: 'button' })
    expect(n.messageIds).toHaveLength(2) // the card and its file
  })

  it('keeps a card whose file failed to upload: reports the file, and a retry does not post it twice', async () => {
    const { h, claude } = await setup()
    const ok = write(path.join(project, 'ok.txt'))
    const bad = write(path.join(project, 'log.txt'))
    const send = () =>
      h.engine.notify({ message: 'Logs', files: [{ path: ok }, { path: bad }], caller: callerOf(claude) })
    const realSendFile = h.messenger.sendFile.bind(h.messenger)
    h.messenger.sendFile = async (threadId, file) => {
      if (file.name === 'log.txt') throw new Error('mock: upload failed')
      return realSendFile(threadId, file)
    }
    const first = await send()
    expect(first.deduplicated).toBe(false)
    expect(first.messageIds).toHaveLength(2) // the card and ok.txt
    expect(first.warnings).toEqual([
      `Could not upload ${bad}: mock: upload failed. The message was posted without it.`,
    ])

    const retry = await send()
    expect(retry).toMatchObject({ deduplicated: true, notificationId: first.notificationId })
    // The retry did nothing: the agent hears again what did not go out.
    expect(retry.warnings).toEqual(first.warnings)
    expect(h.messenger.sent().filter((m) => m.markdown.includes('Logs'))).toHaveLength(1)
  })
})

describe('outbound file policy: what is never sent', () => {
  const orcagram = { home: '', inbox: '' }
  beforeEach(() => {
    orcagram.home = path.join(home, '.orcagram')
    orcagram.inbox = path.join(orcagram.home, 'inbox')
  })
  /** The whole home folder is allowed, as `files.allowedRoots: ["~"]` would. */
  const everywhere = () => ({ projectPaths: [], sharedRoots: [home], homeDir: home, orcagram })

  it("refuses Orcagram's own data even inside an allowed folder, but sends from its inbox", () => {
    for (const name of ['api-token', 'secrets.json', 'orcagram.db', 'config.json']) {
      const file = write(path.join(orcagram.home, name))
      expect([name, code(() => checkOutboundFile(file, everywhere()))]).toEqual([name, 'forbidden'])
    }
    const received = write(path.join(orcagram.inbox, '2026-12-20', 'photo.jpg'))
    expect(checkOutboundFile(received, { ...everywhere(), sharedRoots: [orcagram.inbox] }).path).toBe(
      received,
    )
  })

  it('refuses credentials of common tools, by folder and by name, whatever the case', () => {
    for (const rel of [
      '.claude/.credentials.json',
      '.config/gh/hosts.yml',
      '.aws/credentials',
      '.AWS/config',
      '.docker/config.json',
      '.netrc',
      '.npmrc',
      '.git-credentials',
      'work/.env',
      'work/.env.local',
      'work/prod.env',
      'work/server.PEM',
      '.ssh/id_ed25519',
      'keys/id_work',
      'keys/ID_RSA',
      '.local/share/keyrings/login.keyring',
    ]) {
      const file = write(path.join(home, rel))
      expect([rel, code(() => checkOutboundFile(file, everywhere()))]).toEqual([rel, 'forbidden'])
    }
    for (const rel of ['work/.env.example', 'keys/id_work.pub', 'work/notes.md', 'work/environment.txt']) {
      expect(checkOutboundFile(write(path.join(home, rel)), everywhere()).size).toBe(1)
    }
  })

  it("compares canonical paths: another spelling of Orcagram's folder is still refused", () => {
    write(path.join(orcagram.home, 'api-token'))
    const shouted = path.join(home, '.ORCAGRAM', 'api-token')
    const caseInsensitive = fs.existsSync(shouted)
    // On a case-insensitive file system (macOS) it is the same file and refused; elsewhere it is
    // another name, and nothing is there.
    expect(code(() => checkOutboundFile(shouted, everywhere()))).toBe(
      caseInsensitive ? 'forbidden' : 'invalid_request',
    )
  })

  it('refuses a hard link, which can give any file a harmless name', () => {
    const key = write(path.join(outside, 'id_ed25519'), 'PRIVATE KEY')
    const disguised = path.join(project, 'notes.txt')
    fs.linkSync(key, disguised)
    const err = (() => {
      try {
        checkOutboundFile(disguised, { ...everywhere(), sharedRoots: [project] })
      } catch (e) {
        return e as Error
      }
      return null
    })()
    expect(isOrcagramError(err, 'forbidden')).toBe(true)
    expect(err?.message).toContain('hard links')
  })

  it('refuses a file over the upload limit before reading any of it', () => {
    const big = path.join(project, 'big.bin')
    fs.writeFileSync(big, '')
    fs.truncateSync(big, TELEGRAM_UPLOAD_LIMIT + 1) // sparse: costs no disk
    const reads = vi.spyOn(fs, 'readSync')
    try {
      expect(code(() => readOutboundFile(big, { ...everywhere(), sharedRoots: [project] }))).toBe('too_large')
      expect(reads).not.toHaveBeenCalled()
    } finally {
      reads.mockRestore()
    }
  })

  it('refuses a file reached through a folder swapped for a link while it was opened', () => {
    const folder = path.join(project, 'docs')
    const file = write(path.join(folder, 'notes.txt'), 'harmless')
    write(path.join(outside, 'notes.txt'), 'SECRET')
    const open = fs.openSync.bind(fs)
    const opening = vi.spyOn(fs, 'openSync').mockImplementationOnce((p, flags) => {
      // Between the check and the open, the folder becomes a link to somewhere else.
      fs.renameSync(folder, `${folder}-moved`)
      fs.symlinkSync(outside, folder)
      return open(p, flags)
    })
    try {
      expect(code(() => readOutboundFile(file, { ...everywhere(), sharedRoots: [project] }))).toBe(
        'forbidden',
      )
    } finally {
      opening.mockRestore()
    }
  })

  it('sends from a child folder whose name starts with two dots', () => {
    const file = write(path.join(project, '..cache', 'report.txt'))
    expect(checkOutboundFile(file, { ...everywhere(), sharedRoots: [project] }).path).toBe(file)
  })
})

describe("Orcagram's own folder through the engine", () => {
  it('refuses to post its own files although they lie in a shared folder (temp)', async () => {
    const h = createHarness()
    expect(within(h.home, os.tmpdir())).toBe(true)
    const token = write(path.join(h.home, 'api-token'))
    const err = await h.engine.notify({ message: 'token', files: [{ path: token }] }).catch((e: unknown) => e)
    expect(isOrcagramError(err, 'forbidden')).toBe(true)
    expect((err as Error).message).toContain("Orcagram's own data")
    const received = write(path.join(h.inboxDir, 'photo.png'))
    const sent = await h.engine.notify({ message: 'photo', files: [{ path: received }] })
    expect(sent.messageIds).toHaveLength(2)
  })
})
