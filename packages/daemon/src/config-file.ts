import fs from 'node:fs'
import path from 'node:path'
import { type OrcagramConfig, type OrcagramConfigInput, parseConfig } from '@orcagram/core'
import { OrcagramError, randomToken } from '@orcagram/shared'
import { ZodError } from 'zod'

/** Reads and validates `config.json`; `null` when Orcagram has not been set up yet. */
export function loadConfig(file: string): OrcagramConfig | null {
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (err) {
    throw new OrcagramError('invalid_request', `${file} is not valid JSON: ${(err as Error).message}`)
  }
  try {
    return parseConfig(json)
  } catch (err) {
    if (err instanceof ZodError) {
      const issues = err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
      throw new OrcagramError('invalid_request', `${file}: ${issues}`)
    }
    throw err
  }
}

/** Reads the file as written (unvalidated input), for edits that keep the user's own choices. */
export function readConfigInput(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** Validates and writes the config atomically, readable only by the user. */
export function saveConfig(
  file: string,
  input: OrcagramConfigInput | Record<string, unknown>,
): OrcagramConfig {
  const parsed = parseConfig(input)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(input, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
  return parsed
}

/**
 * Reads a file that must be private to the user: a regular file (not a symbolic link, which is
 * refused by O_NOFOLLOW), owned by the current user, mode 0600. A file of ours with looser
 * permissions is tightened; anyone else's is refused. `null` when it does not exist.
 */
function readPrivateFile(file: string): string | null {
  let fd: number
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP')
      throw new OrcagramError('forbidden', `${file} is a symbolic link; remove it and start Orcagram again`)
    throw err
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new OrcagramError('forbidden', `${file} is not a regular file; remove it`)
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    if (uid !== null) {
      if (stat.uid !== uid)
        throw new OrcagramError(
          'forbidden',
          `${file} belongs to another user (uid ${stat.uid}); remove it and start Orcagram again`,
        )
      if ((stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600)
    }
    return fs.readFileSync(fd, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
}

/** The bearer token of the localhost listener, created on first use; always mode 0600. */
export function ensureApiToken(file: string): string {
  const existing = readPrivateFile(file)?.trim()
  if (existing && existing.length >= 32) return existing
  const token = randomToken(32)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  // Written aside and renamed into place: a rename replaces whatever is at the path atomically.
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
  return token
}

/** Creates a private directory, tightening it if it already exists. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
}
