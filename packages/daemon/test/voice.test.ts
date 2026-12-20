import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpenAiTranscriber, WhisperCliTranscriber } from '../src/voice.js'

let dir: string
let audio: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-voice-'))
  audio = path.join(dir, 'note.ogg')
  fs.writeFileSync(audio, Buffer.alloc(16))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** A stand-in `whisper` CLI: runs `body` with the parsed --output_dir and the audio base name. */
function fakeWhisper(body: string): string {
  const file = path.join(dir, 'whisper')
  fs.writeFileSync(
    file,
    `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2)
const outDir = args[args.indexOf('--output_dir') + 1]
const base = path.basename(args[0], path.extname(args[0]))
${body}
`,
    { mode: 0o755 },
  )
  return file
}

describe('WhisperCliTranscriber', () => {
  it('gives the speech tool a minimal environment without Orcagram secrets or other credentials', async () => {
    const command = fakeWhisper(
      `fs.writeFileSync(path.join(outDir, base + '.json'), JSON.stringify({ text: Object.keys(process.env).sort().join(' ') }))`,
    )
    const transcriber = new WhisperCliTranscriber({
      command,
      model: 'base',
      env: {
        PATH: process.env.PATH,
        HOME: os.homedir(),
        LC_ALL: 'C',
        ORCAGRAM_SECRET_TELEGRAM_BOT_TOKEN: '123456:secret',
        ORCAGRAM_API_TOKEN: 'local-token',
        OPENAI_API_KEY: 'sk-other',
        GITHUB_TOKEN: 'ghp_other',
      },
    })
    const { text } = await transcriber.transcribe(audio)
    const names = text.split(' ')
    expect(names).toEqual(expect.arrayContaining(['HOME', 'LC_ALL', 'PATH']))
    expect(names.filter((n) => /SECRET|TOKEN|KEY/.test(n))).toEqual([])
  })

  it('stops the speech tool when the caller aborts', async () => {
    const command = fakeWhisper('setInterval(() => {}, 1000)')
    const transcriber = new WhisperCliTranscriber({ command, model: 'base', env: { PATH: process.env.PATH } })
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 200)
    await expect(transcriber.transcribe(audio, { signal: controller.signal })).rejects.toThrow(
      /whisper failed/,
    )
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

describe('OpenAiTranscriber', () => {
  it('times out even when the caller passes a signal of its own', async () => {
    const neverAnswers: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      })
    const transcriber = new OpenAiTranscriber({
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'whisper-1',
      apiKey: () => 'key',
      apiKeyHelp: 'test',
      fetch: neverAnswers,
      timeoutMs: 100,
    })
    const callerSignal = new AbortController().signal // the engine, still running
    await expect(transcriber.transcribe(audio, { signal: callerSignal })).rejects.toMatchObject({
      code: 'timeout',
    })
  })

  describe('against a server', () => {
    let server: http.Server
    let respond: (res: http.ServerResponse) => void

    beforeEach(async () => {
      server = http.createServer((req, res) => {
        req.resume()
        req.on('end', () => respond(res))
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    })

    afterEach(async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    })

    const transcriber = () =>
      new OpenAiTranscriber({
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        model: 'whisper-1',
        apiKey: () => 'key',
        apiKeyHelp: 'test',
        timeoutMs: 300,
      })

    it('reports a timeout, not an empty transcript, when the answer stalls after its headers', async () => {
      respond = (res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' })
        res.write('{"text":')
      }
      await expect(transcriber().transcribe(audio)).rejects.toMatchObject({ code: 'timeout' })
    })

    it('refuses a successful answer that is not a transcript', async () => {
      respond = (res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html>proxy</html>')
      await expect(transcriber().transcribe(audio)).rejects.toMatchObject({ code: 'messenger_error' })
    })

    it('reports a failed request by its status even when the error body is not JSON', async () => {
      respond = (res) => res.writeHead(502, 'Bad Gateway').end('<html>upstream down</html>')
      await expect(transcriber().transcribe(audio)).rejects.toMatchObject({
        code: 'internal',
        message: 'Speech service answered 502: Bad Gateway',
      })
      respond = (res) => res.writeHead(401).end(JSON.stringify({ error: { message: 'Incorrect API key' } }))
      await expect(transcriber().transcribe(audio)).rejects.toMatchObject({
        code: 'unauthorized',
        message: 'Speech service answered 401: Incorrect API key',
      })
    })

    it('returns the transcript', async () => {
      respond = (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"text":" hello "}')
      await expect(transcriber().transcribe(audio)).resolves.toMatchObject({ text: 'hello' })
    })
  })
})
