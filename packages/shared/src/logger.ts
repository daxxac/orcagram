import fs from 'node:fs'
import path from 'node:path'
import { redactSecrets, redactValue } from './redact.js'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export type LogFields = Record<string, unknown>

export interface Logger {
  debug(message: string, fields?: LogFields): void
  info(message: string, fields?: LogFields): void
  warn(message: string, fields?: LogFields): void
  error(message: string, fields?: LogFields): void
  child(scope: string): Logger
}

export interface LogRecord {
  ts: string
  level: LogLevel
  scope: string
  msg: string
  fields?: LogFields
}

export interface LogSink {
  write(record: LogRecord): void
}

export interface LoggerOptions {
  level?: LogLevel
  scope?: string
  sinks: LogSink[]
}

function serializeError(err: unknown): unknown {
  if (err instanceof Error) {
    const withCode = err as Error & { code?: unknown }
    return {
      name: err.name,
      message: err.message,
      code: withCode.code,
      stack: err.stack?.split('\n').slice(0, 6).join('\n'),
    }
  }
  return err
}

export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVEL_ORDER[options.level ?? 'info']
  const make = (scope: string): Logger => {
    const emit = (level: LogLevel, msg: string, fields?: LogFields) => {
      if (LEVEL_ORDER[level] < threshold) return
      let cleanFields: LogFields | undefined
      if (fields) {
        cleanFields = {}
        for (const [k, v] of Object.entries(fields))
          cleanFields[k] = k === 'err' || k === 'error' ? serializeError(v) : v
        cleanFields = redactValue(cleanFields)
      }
      const record: LogRecord = { ts: new Date().toISOString(), level, scope, msg: redactSecrets(msg) }
      if (cleanFields && Object.keys(cleanFields).length > 0) record.fields = cleanFields
      for (const sink of options.sinks) {
        try {
          sink.write(record)
        } catch {
          // A failing sink must never take the process down; other sinks still get the record.
        }
      }
    }
    return {
      debug: (m, f) => emit('debug', m, f),
      info: (m, f) => emit('info', m, f),
      warn: (m, f) => emit('warn', m, f),
      error: (m, f) => emit('error', m, f),
      child: (s) => make(scope ? `${scope}.${s}` : s),
    }
  }
  return make(options.scope ?? '')
}

/** JSON-lines file sink with size-based rotation (`daemon.log` → `daemon.log.1` …). */
export class RotatingFileSink implements LogSink {
  private fd: number | null = null
  private size = 0

  constructor(
    private readonly file: string,
    private readonly maxBytes = 5 * 1024 * 1024,
    private readonly keep = 3,
  ) {}

  private open(): number {
    if (this.fd !== null) return this.fd
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    this.fd = fs.openSync(this.file, 'a', 0o600)
    this.size = fs.fstatSync(this.fd).size
    return this.fd
  }

  private rotate(): void {
    if (this.fd !== null) fs.closeSync(this.fd)
    this.fd = null
    for (let i = this.keep - 1; i >= 1; i--) {
      const from = `${this.file}.${i}`
      if (fs.existsSync(from)) fs.renameSync(from, `${this.file}.${i + 1}`)
    }
    if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.1`)
  }

  write(record: LogRecord): void {
    const line = `${JSON.stringify(record)}\n`
    const fd = this.open()
    fs.writeSync(fd, line)
    this.size += Buffer.byteLength(line)
    if (this.size >= this.maxBytes) this.rotate()
  }

  close(): void {
    if (this.fd !== null) fs.closeSync(this.fd)
    this.fd = null
  }
}

/** Human-readable sink for foreground runs and the CLI. */
export class ConsoleSink implements LogSink {
  constructor(private readonly stream: NodeJS.WritableStream = process.stderr) {}

  write(record: LogRecord): void {
    const time = record.ts.slice(11, 19)
    const fields = record.fields ? ` ${JSON.stringify(record.fields)}` : ''
    const scope = record.scope ? ` [${record.scope}]` : ''
    this.stream.write(`${time} ${record.level.toUpperCase().padEnd(5)}${scope} ${record.msg}${fields}\n`)
  }
}

/** Collects records in memory — used by tests and by `doctor` to show recent problems. */
export class MemorySink implements LogSink {
  readonly records: LogRecord[] = []
  constructor(private readonly limit = 500) {}
  write(record: LogRecord): void {
    this.records.push(record)
    if (this.records.length > this.limit) this.records.shift()
  }
}

export const silentLogger: Logger = createLogger({ sinks: [] })
