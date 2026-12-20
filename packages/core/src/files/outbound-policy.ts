import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { OrcagramError } from '@orcagram/shared'

/** Telegram bots upload at most 50 MB per file. */
export const TELEGRAM_UPLOAD_LIMIT = 50 * 1024 * 1024

/**
 * Folders whose contents are credentials, wherever they are (as path segments, compared without
 * regard to case: macOS file systems ignore it).
 */
const SECRET_DIRS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.password-store',
  '.config/gcloud',
  '.config/gh',
  '.local/share/keyrings',
].map((dir) => dir.split('/'))
/** Folders of the home directory whose contents are credentials. */
const HOME_SECRET_DIRS = ['Library/Keychains']

/** File names that hold keys, tokens or passwords wherever they are. */
const SECRET_FILES: Array<[RegExp, string]> = [
  [/^\.env(\..+)?$|^[^.].*\.env$/i, 'environment file'],
  [/^id_[a-z0-9_-]+$/i, 'SSH private key'],
  [/\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|gpg|asc)$/i, 'key or certificate store'],
  [/\.keychain(-db)?$/i, 'keychain'],
  [/^[._]?(netrc|npmrc|pypirc|git-credentials|pgpass|htpasswd)$/i, 'credentials file'],
  [/^\.?(credentials|service[-_]account.*|auth|secrets?|tokens?)\.(json|ya?ml|toml)$/i, 'credentials file'],
]

/** Templates that only describe secrets. */
const HARMLESS = /^\.env\.(example|sample|template|dist)$/i

/** Orcagram's own folder: never a source of files, except its inbox of files received from Telegram. */
export interface OrcagramFolders {
  /** `paths.home`: the API token, secrets, database and config. */
  home: string
  /** Files received from Telegram (inside `home`). */
  inbox: string
}

export interface OutboundFileScope {
  /** Folders of the calling agent's project (its checkouts). */
  projectPaths: readonly string[]
  /** Folders every caller may send from: temp, Orcagram's inbox, folders the user allowed. */
  sharedRoots: readonly string[]
  homeDir: string
  orcagram: OrcagramFolders
}

/**
 * The canonical path: links resolved, and each name as the file system stores it (`.native`; the
 * JS `realpathSync` keeps the caller's case, which a case-insensitive file system accepts). Every
 * comparison here is between canonical paths. Null when nothing is there.
 */
function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
}

function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** Whether `segments` holds `dir` (a run of segments), ignoring case. */
function hasDir(segments: readonly string[], dir: readonly string[]): boolean {
  for (let i = 0; i + dir.length <= segments.length; i++) {
    if (dir.every((part, j) => segments[i + j] === part.toLowerCase())) return true
  }
  return false
}

/** Why `real` (a resolved path) looks like a secret, or null. */
export function secretKind(real: string, homeDir: string): string | null {
  const name = path.basename(real)
  if (!HARMLESS.test(name)) for (const [pattern, kind] of SECRET_FILES) if (pattern.test(name)) return kind
  const home = (realOrNull(homeDir) ?? homeDir).toLowerCase()
  const lower = real.toLowerCase()
  for (const dir of HOME_SECRET_DIRS) if (within(lower, path.join(home, dir.toLowerCase()))) return 'keychain'
  // Folders only: the file's own name was judged above.
  const folders = lower.split(path.sep).slice(0, -1)
  for (const dir of SECRET_DIRS) if (hasDir(folders, dir)) return `inside ${dir.join('/')}`
  return null
}

/** Whether `real` is Orcagram's own data (outside its inbox). */
function orcagramData(real: string, folders: OrcagramFolders): boolean {
  const home = realOrNull(folders.home) ?? folders.home
  const inbox = realOrNull(folders.inbox) ?? folders.inbox
  return within(real, home) && !within(real, inbox)
}

/** A file cleared for sending: its canonical path and size. */
export interface OutboundFile {
  path: string
  size: number
}

/**
 * Checks a file an agent asks Orcagram to send to Telegram, reading it once to take its SHA-256
 * digest; nothing of its content is kept. Only files under the caller's project or a shared folder
 * are sent, and never ones that look like credentials — so a prompt-injected agent cannot use
 * Orcagram to post `~/.ssh/id_ed25519`. See `openChecked` for what is checked about the file read.
 */
export function checkOutboundFile(file: string, scope: OutboundFileScope): OutboundFile & { digest: string } {
  return openChecked(file, scope, (fd, checked) => {
    const hash = createHash('sha256')
    const size = readChunks(fd, file, (chunk) => hash.update(chunk))
    return { ...checked, size, digest: hash.digest('hex') }
  })
}

/**
 * Checks a file again, as `checkOutboundFile` does, and reads its content for upload: the bytes
 * sent are the bytes read from the file checked, never a path reopened later.
 */
export function readOutboundFile(file: string, scope: OutboundFileScope): OutboundFile & { data: Buffer } {
  return openChecked(file, scope, (fd, checked) => {
    const chunks: Buffer[] = []
    const size = readChunks(fd, file, (chunk) => chunks.push(chunk))
    return { ...checked, size, data: Buffer.concat(chunks, size) }
  })
}

/** The canonical path of `file` when policy allows sending it; throws why not otherwise. */
function allowedPath(file: string, scope: OutboundFileScope): string {
  if (!path.isAbsolute(file))
    throw new OrcagramError('invalid_request', `File paths must be absolute: ${file}`)
  const real = realOrNull(file)
  if (!real) throw new OrcagramError('invalid_request', `File not found: ${file}`)
  const roots = [...scope.projectPaths, ...scope.sharedRoots]
    .map(realOrNull)
    .filter((r): r is string => r !== null)
  if (!roots.some((root) => within(real, root))) {
    throw new OrcagramError(
      'forbidden',
      `Not sending ${file}: it is outside this project's folders and the shared folders. ` +
        'Copy it into the project or a temp folder, or add its folder to files.allowedRoots in the Orcagram config.',
    )
  }
  if (orcagramData(real, scope.orcagram))
    throw new OrcagramError('forbidden', `Not sending ${file}: it is Orcagram's own data (tokens, settings).`)
  const secret = secretKind(real, scope.homeDir)
  if (secret) throw new OrcagramError('forbidden', `Not sending ${file}: it looks like a secret (${secret}).`)
  return real
}

/**
 * Opens the file at the allowed canonical path of `file` and hands the open handle to `use`.
 *
 * Guaranteed about the file `use` reads: it is a regular file (not a FIFO or device — `O_NONBLOCK`
 * keeps a FIFO from blocking the open), with no other hard link (a hard link gives any file, say
 * `~/.ssh/id_ed25519`, a harmless name in the project), of at most 50 MB when opened; its last path
 * segment was not a symlink when it was opened (`O_NOFOLLOW`); and after it was opened, `file` still
 * resolved to the same allowed canonical path, which named this very file (same device and inode).
 *
 * Not guaranteed — Node has no `openat`/`O_BENEATH` to pin the folders on the way: a parent folder
 * swapped for a link to elsewhere just before the open and swapped back before the re-check.
 */
function openChecked<T>(
  file: string,
  scope: OutboundFileScope,
  use: (fd: number, checked: OutboundFile) => T,
): T {
  const real = allowedPath(file, scope)
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  let fd: number
  try {
    fd = fs.openSync(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw changed(file)
    if (code === 'ENOENT') throw new OrcagramError('invalid_request', `File not found: ${file}`)
    throw err
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new OrcagramError('invalid_request', `Not a regular file: ${file}`)
    if (stat.nlink > 1)
      throw new OrcagramError(
        'forbidden',
        `Not sending ${file}: it has other hard links, so it may be another file under a harmless name. Send a copy.`,
      )
    if (stat.size > TELEGRAM_UPLOAD_LIMIT) throw tooLarge(file)
    // What was opened is still what the checked path names: no link on the way was swapped.
    if (allowedPath(file, scope) !== real) throw changed(file)
    const there = statOrNull(real)
    if (!there || there.dev !== stat.dev || there.ino !== stat.ino) throw changed(file)
    return use(fd, { path: real, size: stat.size })
  } finally {
    fs.closeSync(fd)
  }
}

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
}

function changed(file: string): OrcagramError {
  return new OrcagramError('forbidden', `Not sending ${file}: it changed while it was being checked.`)
}

function tooLarge(file: string): OrcagramError {
  return new OrcagramError('too_large', `File is larger than 50 MB: ${file}`)
}

/**
 * Reads `fd` to its end in chunks handed to `take`; returns the byte count. Refuses content past
 * the upload limit, which a file growing while it is read can reach after its size was checked.
 */
function readChunks(fd: number, file: string, take: (chunk: Buffer) => void): number {
  let total = 0
  for (;;) {
    const chunk = Buffer.allocUnsafe(256 * 1024)
    const n = fs.readSync(fd, chunk, 0, chunk.length, null)
    if (n === 0) return total
    total += n
    if (total > TELEGRAM_UPLOAD_LIMIT) throw tooLarge(file)
    take(chunk.subarray(0, n))
  }
}
