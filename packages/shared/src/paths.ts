import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OrcagramError } from './errors.js'

/** Every filesystem location Orcagram uses. All of them are private to the current OS user. */
export interface OrcagramPaths {
  /** Data directory (mode 0700): config, database, API token, attachments. */
  home: string
  configFile: string
  dbFile: string
  /**
   * Local API endpoint: a Unix domain socket path, or a named pipe on Windows. The socket always
   * sits in a directory private to the user (see `ensureSocketDir`), never directly in a shared
   * folder such as `/tmp`, where another local user could create the path first.
   */
  socketPath: string
  /** Bearer token for the optional localhost TCP listener (mode 0600). */
  apiTokenFile: string
  /** Port the localhost TCP listener actually bound, written by the daemon. */
  apiPortFile: string
  lockFile: string
  logDir: string
  logFile: string
  /** Files received from Telegram and handed to agents. */
  inboxDir: string
  /** Backups (for example a Telegram webhook configuration replaced during init). */
  backupDir: string
}

export interface ResolvePathsOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homedir?: string
  tmpdir?: string
  uid?: number
}

/** macOS caps sun_path at 104 bytes including the terminating NUL; Linux at 108. */
const MAX_SOCKET_PATH = 100

export function resolvePaths(options: ResolvePathsOptions = {}): OrcagramPaths {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homedir = options.homedir ?? os.homedir()
  const tmpdir = options.tmpdir ?? os.tmpdir()
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0)
  const p = platform === 'win32' ? path.win32 : path.posix

  let home: string
  let logDir: string
  let runtimeDir: string | undefined
  const override = env.ORCAGRAM_HOME?.trim()
  if (override) {
    home = p.resolve(override)
    logDir = p.join(home, 'logs')
  } else if (platform === 'darwin') {
    home = p.join(homedir, 'Library', 'Application Support', 'orcagram')
    logDir = p.join(homedir, 'Library', 'Logs', 'orcagram')
  } else if (platform === 'win32') {
    const appData = env.APPDATA ?? p.join(homedir, 'AppData', 'Roaming')
    home = p.join(appData, 'orcagram')
    logDir = p.join(home, 'logs')
  } else {
    const dataHome = env.XDG_DATA_HOME || p.join(homedir, '.local', 'share')
    const stateHome = env.XDG_STATE_HOME || p.join(homedir, '.local', 'state')
    home = p.join(dataHome, 'orcagram')
    logDir = p.join(stateHome, 'orcagram')
    runtimeDir = env.XDG_RUNTIME_DIR || undefined
  }

  let socketPath: string
  if (platform === 'win32') {
    const user = (env.USERNAME ?? 'user').replace(/[^A-Za-z0-9_.-]/g, '_')
    socketPath = `\\\\.\\pipe\\orcagram-${user}`
  } else {
    socketPath = p.join(runtimeDir && !override ? p.join(runtimeDir, 'orcagram') : home, 'orcagram.sock')
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
      // A short path in the temp folder. /tmp is shared on Linux, so the socket gets a directory of
      // its own, which the daemon creates with mode 0700 and verifies before listening.
      socketPath = p.join(tmpdir, `orcagram-${uid}`, 'orcagram.sock')
    }
  }

  return {
    home,
    configFile: p.join(home, 'config.json'),
    dbFile: p.join(home, 'orcagram.db'),
    socketPath,
    apiTokenFile: p.join(home, 'api-token'),
    apiPortFile: p.join(home, 'api-port'),
    lockFile: p.join(home, 'instance.lock'),
    logDir,
    logFile: p.join(logDir, 'daemon.log'),
    inboxDir: p.join(home, 'inbox'),
    backupDir: p.join(home, 'backups'),
  }
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

/** Windows named pipes (`\\.\pipe\…`) are not files and carry no POSIX owner or mode. */
export function isNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith('\\\\.\\pipe\\')
}

/**
 * Creates the directory of the API socket (mode 0700) and verifies it: a real directory, not a
 * symbolic link, owned by the current user, mode exactly 0700. Anything else may have been
 * prepared by another local user to intercept the API, so the daemon refuses to listen there.
 */
export function ensureSocketDir(dir: string, uid: number | null = currentUid()): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new OrcagramError(
      'forbidden',
      `The socket directory ${dir} must be a directory, not a link; remove it`,
    )
  if (uid === null) return
  if (stat.uid !== uid)
    throw new OrcagramError(
      'forbidden',
      `The socket directory ${dir} belongs to another user (uid ${stat.uid}); remove it and start again`,
    )
  const mode = stat.mode & 0o777
  if (mode !== 0o700)
    throw new OrcagramError(
      'forbidden',
      `The socket directory ${dir} has mode ${mode.toString(8).padStart(4, '0')}; it must be 0700 (chmod 700 it)`,
    )
}

/**
 * Before a client connects: the socket exists, is a socket and belongs to the current user, so a
 * socket another user created cannot collect requests (and the agent's messages) meant for
 * Orcagram.
 */
export function verifySocketOwner(socketPath: string, uid: number | null = currentUid()): void {
  if (uid === null || isNamedPipe(socketPath)) return
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(socketPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      throw new OrcagramError(
        'daemon_unreachable',
        'The Orcagram daemon is not running. Start it with `orcagram start`.',
        { cause: 'ENOENT' },
      )
    throw err
  }
  if (!stat.isSocket())
    throw new OrcagramError('forbidden', `${socketPath} is not a socket; refusing to connect`)
  if (stat.uid !== uid)
    throw new OrcagramError(
      'forbidden',
      `${socketPath} belongs to another user (uid ${stat.uid}); refusing to connect`,
    )
}
