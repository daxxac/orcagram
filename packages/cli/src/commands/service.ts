import fs from 'node:fs'
import { Daemon, defaultSecretStore, readConfigInput } from '@orcagram/daemon'
import { errorMessage, isOrcagramError, resolvePaths } from '@orcagram/shared'
import { type Context, daemonHealth, waitForDaemon } from '../context.js'
import { installRuntime, installShim, type RuntimeInfo, removeShim } from '../runtime.js'
import { ensureService, restartService, serviceState, stopService, uninstallService } from '../service.js'
import { confirm, err, out, step } from '../ui.js'

/**
 * Where the executables the daemon runs live, so the service's PATH reaches them: the paths `init`
 * stored in config.json (`host.orcaBin`, `voice.command`). Never this shell's PATH, so the plist is
 * the same from every terminal; ffmpeg, which Whisper runs, is found next to Whisper or in the
 * system directories.
 */
export function serviceTools(ctx: Context): Array<string | null> {
  const config = readConfigInput(ctx.paths.configFile) ?? {}
  const host = (config.host ?? {}) as { orcaBin?: string }
  const voice = (config.voice ?? {}) as { engine?: string; command?: string }
  return [host.orcaBin ?? null, voice.engine === 'openai-whisper' ? (voice.command ?? null) : null]
}

/**
 * Brings the background service up to date and running, then waits for the daemon: loads or
 * starts it when needed, restarts it in place when only the runtime changed, and otherwise asks
 * the running daemon to re-read its settings when `reloadConfig` is set.
 */
export async function bringUpService(
  ctx: Context,
  runtime: RuntimeInfo,
  options: { reloadConfig?: boolean; configured?: boolean } = {},
) {
  const before = await daemonHealth(ctx.client)
  const { started } = await ensureService(runtime, ctx.paths, { tools: serviceTools(ctx) })
  let replacing = started ? before?.pid : undefined
  if (!started && runtime.changed) {
    restartService()
    replacing = before?.pid
  }
  // The same daemon keeps running: have it re-read the settings that just changed.
  if (before && replacing === undefined && options.reloadConfig) await ctx.client.reload()
  return waitForDaemon(ctx.client, { timeoutMs: 30_000, replacing, configured: options.configured })
}

/**
 * Whether there are settings for the daemon to start its engine with: then a fresh daemon is
 * waited for until it has (its HTTP API answers a moment before the engine is configured).
 */
function hasSettings(ctx: Context): boolean {
  return fs.existsSync(ctx.paths.configFile)
}

export async function runStart(ctx: Context): Promise<void> {
  const runtime = installRuntime(ctx.paths)
  const health = await bringUpService(ctx, runtime, { configured: hasSettings(ctx) })
  installShim(runtime)
  out(
    `Orcagram ${health.version} is running (pid ${health.pid})${health.configured ? '' : ' — not configured yet: run orcagram init'}`,
  )
}

export async function runStop(ctx: Context): Promise<void> {
  if (serviceState().loaded) {
    stopService()
    out('Stopped the background service (it starts again at login; `orcagram uninstall` removes it).')
    return
  }
  if (await daemonHealth(ctx.client)) {
    await ctx.client.shutdown()
    out('Stopped the daemon.')
    return
  }
  out('Orcagram is not running.')
}

export async function runRestart(ctx: Context): Promise<void> {
  if (!serviceState().loaded) return runStart(ctx)
  const before = await daemonHealth(ctx.client)
  restartService()
  const health = await waitForDaemon(ctx.client, {
    timeoutMs: 30_000,
    replacing: before?.pid,
    configured: hasSettings(ctx),
  })
  out(`Restarted (pid ${health.pid}).`)
}

/** `orcagram daemon`: the service itself, in the foreground (launchd runs this). */
export async function runDaemon(): Promise<void> {
  const daemon = new Daemon({ paths: resolvePaths(), console: process.stderr.isTTY === true })
  const stop = (signal: string) => {
    void daemon.stop(signal)
  }
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('uncaughtException', (e) => {
    daemon.logger.error('uncaught exception', { err: e })
    void daemon.stop('crash').finally(() => process.exit(1))
  })
  process.on('unhandledRejection', (reason) => {
    daemon.logger.error('unhandled rejection', { err: reason })
  })
  try {
    await daemon.start()
  } catch (e) {
    if (isOrcagramError(e, 'conflict')) {
      err(errorMessage(e))
      // Exit 0: launchd must not keep restarting a second copy.
      process.exit(0)
    }
    throw e
  }
  await daemon.stopped
  process.exit(0)
}

export async function runUninstall(ctx: Context, purge: boolean, yes: boolean): Promise<void> {
  if (uninstallService()) step('ok', 'Background service removed')
  else if (await daemonHealth(ctx.client)) {
    await ctx.client.shutdown()
    step('ok', 'Daemon stopped')
  }
  const shim = removeShim()
  if (shim) step('ok', 'Removed', shim)
  if (!purge) {
    out(
      'Kept your settings, database and Telegram topics. `orcagram uninstall --purge` deletes local data too.',
    )
    return
  }
  if (!yes && !(await confirm(`Delete ${ctx.paths.home} and the stored bot token? Telegram topics stay.`)))
    return
  const config = readConfigInput(ctx.paths.configFile)
  const tokenSecret =
    ((config?.telegram ?? {}) as { tokenSecret?: string }).tokenSecret ?? 'telegram-bot-token'
  const secrets = defaultSecretStore(ctx.paths.home)
  try {
    secrets.delete(tokenSecret)
    step('ok', 'Bot token removed', secrets.kind)
  } catch (e) {
    step('warn', 'Bot token', errorMessage(e))
  }
  fs.rmSync(ctx.paths.home, { recursive: true, force: true })
  fs.rmSync(ctx.paths.logDir, { recursive: true, force: true })
  step('ok', 'Deleted', ctx.paths.home)
}
