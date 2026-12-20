import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { OrcagramError } from '@orcagram/shared'

/** Where Orcagram keeps secrets (the bot token, an optional speech API key). Never config.json. */
export interface SecretStore {
  readonly kind: string
  get(name: string): string | null
  set(name: string, value: string): void
  delete(name: string): void
}

export const KEYCHAIN_SERVICE = 'orcagram'
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/

function checkName(name: string): string {
  if (!NAME.test(name)) throw new OrcagramError('invalid_request', `Invalid secret name: ${name}`)
  return name
}

/**
 * macOS Keychain through `security`. The value travels on stdin, hex-encoded, so it never shows up
 * in the process list or needs quoting.
 */
export class KeychainSecretStore implements SecretStore {
  readonly kind = 'macOS Keychain'

  constructor(
    private readonly service = KEYCHAIN_SERVICE,
    private readonly bin = '/usr/bin/security',
  ) {}

  get(name: string): string | null {
    const r = spawnSync(
      this.bin,
      ['find-generic-password', '-a', checkName(name), '-s', this.service, '-w'],
      {
        encoding: 'utf8',
      },
    )
    if (r.status === 0) return r.stdout.replace(/\n$/, '')
    // 44: "The specified item could not be found in the keychain."
    if (r.status === 44) return null
    throw new OrcagramError(
      'internal',
      `Keychain read failed: ${(r.stderr || '').trim() || `exit ${r.status}`}`,
    )
  }

  set(name: string, value: string): void {
    if (/[\r\n]/.test(value)) throw new OrcagramError('invalid_request', 'Secret values are single-line')
    const hex = Buffer.from(value, 'utf8').toString('hex')
    const r = spawnSync(this.bin, ['-i'], {
      input: `add-generic-password -U -a ${checkName(name)} -s ${this.service} -X ${hex}\n`,
      encoding: 'utf8',
    })
    if (r.status !== 0)
      throw new OrcagramError('internal', `Keychain write failed: ${(r.stderr || '').trim()}`)
  }

  delete(name: string): void {
    const r = spawnSync(this.bin, ['delete-generic-password', '-a', checkName(name), '-s', this.service], {
      encoding: 'utf8',
    })
    if (r.status !== 0 && r.status !== 44)
      throw new OrcagramError('internal', `Keychain delete failed: ${(r.stderr || '').trim()}`)
  }
}

/** A JSON file readable only by the user: Linux and Windows until native stores are added. */
export class FileSecretStore implements SecretStore {
  readonly kind = 'private file'

  constructor(readonly file: string) {}

  private read(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, string>
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw err
    }
  }

  private write(values: Record<string, string>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }

  get(name: string): string | null {
    return this.read()[checkName(name)] ?? null
  }

  set(name: string, value: string): void {
    this.write({ ...this.read(), [checkName(name)]: value })
  }

  delete(name: string): void {
    const values = this.read()
    delete values[checkName(name)]
    this.write(values)
  }
}

/**
 * Read-only secrets from the environment (`ORCAGRAM_SECRET_TELEGRAM_BOT_TOKEN`), layered over a
 * persistent store: containers and CI pass the token without touching a keychain.
 */
export class EnvSecretStore implements SecretStore {
  readonly kind: string

  constructor(
    private readonly inner: SecretStore,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.kind = inner.kind
  }

  static variable(name: string): string {
    return `ORCAGRAM_SECRET_${checkName(name).replace(/[.-]/g, '_').toUpperCase()}`
  }

  get(name: string): string | null {
    const fromEnv = this.env[EnvSecretStore.variable(name)]?.trim()
    return fromEnv || this.inner.get(name)
  }

  set(name: string, value: string): void {
    this.inner.set(name, value)
  }

  delete(name: string): void {
    this.inner.delete(name)
  }
}

export function defaultSecretStore(home: string, env: NodeJS.ProcessEnv = process.env): SecretStore {
  const base =
    process.platform === 'darwin' && fs.existsSync('/usr/bin/security')
      ? new KeychainSecretStore()
      : new FileSecretStore(path.join(home, 'secrets.json'))
  return new EnvSecretStore(base, env)
}

/** `security` exists and the login keychain answers (used by `doctor`). */
export function keychainAvailable(): boolean {
  try {
    execFileSync('/usr/bin/security', ['default-keychain'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
