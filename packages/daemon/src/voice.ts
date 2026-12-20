import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { OrcagramConfig, Transcriber, TranscriptionResult } from '@orcagram/core'
import { type ErrorCode, errorMessage, OrcagramError, which, withTimeout } from '@orcagram/shared'
import type { SecretStore } from './secrets.js'

const TRANSCRIBE_TIMEOUT_MS = 10 * 60_000

/**
 * Variables the local speech tools need: where programs and the user's files are, locale, temp
 * folders, Python and GPU setup, proxies and CA bundles for the one-time model download. Nothing
 * else of the daemon's environment is passed on: it may hold the bot token
 * (`ORCAGRAM_SECRET_*`) and other credentials.
 */
const SPEECH_TOOL_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONIOENCODING',
  'VIRTUAL_ENV',
  'CONDA_PREFIX',
  'LD_LIBRARY_PATH',
  'CUDA_HOME',
  'CUDA_VISIBLE_DEVICES',
  'OMP_NUM_THREADS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  // Windows
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
])

/** The part of `env` a speech tool may see (see SPEECH_TOOL_ENV); `LC_*` locale variables too. */
export function speechToolEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env))
    if (value !== undefined && (SPEECH_TOOL_ENV.has(name) || name.startsWith('LC_'))) out[name] = value
  return out
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env, signal, timeout: TRANSCRIBE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message)
            .trim()
            .split('\n')
            .slice(-3)
            .join(' ')
          reject(new OrcagramError('internal', `${path.basename(file)} failed: ${detail}`))
        } else resolve(stdout)
      },
    )
  })
}

/** OpenAI's open-source `whisper` CLI, run locally (it decodes audio with ffmpeg). */
export class WhisperCliTranscriber implements Transcriber {
  readonly engine = 'openai-whisper'

  constructor(
    private readonly options: { command?: string; model: string; language?: string; env?: NodeJS.ProcessEnv },
  ) {}

  private get env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env
  }

  private command(): string | null {
    return this.options.command ?? which('whisper', this.env)
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    const command = this.command()
    if (!command) return { ok: false, detail: '`whisper` was not found on PATH (pip install openai-whisper)' }
    if (!which('ffmpeg', this.env))
      return { ok: false, detail: 'ffmpeg was not found on PATH; whisper needs it' }
    return { ok: true, detail: `${command} (model ${this.options.model})` }
  }

  async transcribe(
    audioPath: string,
    options: { languageHint?: string | null; signal?: AbortSignal } = {},
  ): Promise<TranscriptionResult> {
    const command = this.command()
    if (!command) throw new OrcagramError('unsupported', 'The local whisper CLI is not installed')
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcagram-whisper-'))
    const started = Date.now()
    try {
      const language = this.options.language ?? options.languageHint ?? null
      const args = [
        audioPath,
        '--model',
        this.options.model,
        '--output_format',
        'json',
        '--output_dir',
        outDir,
        '--fp16',
        'False',
        '--verbose',
        'False',
        '--task',
        'transcribe',
      ]
      if (language) args.push('--language', language)
      await run(command, args, speechToolEnv(this.env), options.signal)
      const base = path.basename(audioPath, path.extname(audioPath))
      const result = JSON.parse(fs.readFileSync(path.join(outDir, `${base}.json`), 'utf8')) as {
        text?: string
        language?: string
      }
      return {
        text: (result.text ?? '').trim(),
        language: result.language ?? null,
        durationMs: Date.now() - started,
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true })
    }
  }
}

/** OpenAI's transcription endpoint (or a compatible one), with the user's own key. */
export class OpenAiTranscriber implements Transcriber {
  readonly engine = 'openai-api'

  constructor(
    private readonly options: {
      baseUrl: string
      model: string
      language?: string
      apiKey: () => string | null
      /** Where the key belongs, for the message shown while it is missing. */
      apiKeyHelp: string
      fetch?: typeof fetch
      /** Upper bound for one request (default 10 minutes), also when the caller passes a signal. */
      timeoutMs?: number
    },
  ) {}

  async available(): Promise<{ ok: boolean; detail: string }> {
    return this.options.apiKey()
      ? { ok: true, detail: `${this.options.baseUrl} (model ${this.options.model})` }
      : { ok: false, detail: `no API key: ${this.options.apiKeyHelp}` }
  }

  async transcribe(
    audioPath: string,
    options: { languageHint?: string | null; signal?: AbortSignal } = {},
  ): Promise<TranscriptionResult> {
    const key = this.options.apiKey()
    if (!key) throw new OrcagramError('not_configured', 'No API key for the speech service')
    const started = Date.now()
    const form = new FormData()
    const data = fs.readFileSync(audioPath)
    form.append('file', new Blob([data]), path.basename(audioPath))
    form.append('model', this.options.model)
    const language = this.options.language ?? options.languageHint
    if (language) form.append('language', language)
    form.append('response_format', 'json')
    const doFetch = this.options.fetch ?? fetch
    const timeoutMs = this.options.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS
    const failure = (err: unknown, code: ErrorCode, what: string) =>
      err instanceof Error && err.name === 'TimeoutError'
        ? new OrcagramError('timeout', `The speech service did not answer within ${timeoutMs} ms`)
        : new OrcagramError(code, `${what}: ${errorMessage(err)}`)
    let res: Response
    try {
      res = await doFetch(`${this.options.baseUrl.replace(/\/$/, '')}/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: form,
        signal: withTimeout(options.signal, timeoutMs),
      })
    } catch (err) {
      throw failure(err, 'internal', 'Speech service unreachable')
    }
    if (!res.ok) {
      // The body of an error only adds detail: when it cannot be read, the status says enough.
      const detail = await res.text().then(serviceErrorMessage, (err: unknown) => errorMessage(err))
      throw new OrcagramError(
        res.status === 401 ? 'unauthorized' : 'internal',
        `Speech service answered ${res.status}: ${detail ?? res.statusText}`,
      )
    }
    let body: unknown
    try {
      body = await res.json()
    } catch (err) {
      throw failure(err, 'messenger_error', 'Unreadable answer from the speech service')
    }
    const text = (body as { text?: unknown } | null)?.text
    if (typeof text !== 'string')
      throw new OrcagramError('messenger_error', 'The speech service answered without a transcript')
    return { text: text.trim(), language: language ?? null, durationMs: Date.now() - started }
  }
}

/** `error.message` of an OpenAI-style error body; null when the body is not one. */
function serviceErrorMessage(body: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
  const message = (parsed as { error?: { message?: unknown } } | null)?.error?.message
  return typeof message === 'string' ? message : null
}

export function createTranscriber(
  voice: OrcagramConfig['voice'],
  secrets: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
): Transcriber | null {
  switch (voice.engine) {
    case 'none':
      return null
    case 'openai-whisper':
      return new WhisperCliTranscriber({
        command: voice.command,
        model: voice.model,
        language: voice.language,
        env,
      })
    case 'openai-api':
      return new OpenAiTranscriber({
        baseUrl: voice.apiBaseUrl,
        model: voice.apiModel,
        language: voice.language,
        apiKey: () => secrets.get(voice.apiKeySecret),
        apiKeyHelp: `run \`orcagram voice key\` (it goes into the ${secrets.kind} as "${voice.apiKeySecret}")`,
      })
  }
}
