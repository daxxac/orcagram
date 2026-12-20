import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { defaultSecretStore, readConfigInput } from '@orcagram/daemon'
import { type Check, collectCallerContext, errorMessage, ORCAGRAM_VERSION } from '@orcagram/shared'
import { createApi, takeOverWebhook } from '@orcagram/telegram-adapter'
import { type Context, daemonHealth } from '../context.js'
import { installedRuntimeVersion, MIN_NODE_TEXT, nodeSupported } from '../runtime.js'
import { serviceState } from '../service.js'
import { c, confirm, out, printChecks, printJson } from '../ui.js'
import { configuredOrcaBin, runPluginInstall } from './plugin.js'

function mode(file: string): number | null {
  try {
    return fs.statSync(file).mode & 0o777
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

async function localChecks(ctx: Context): Promise<Check[]> {
  const checks: Check[] = []
  checks.push(
    nodeSupported()
      ? { id: 'node', title: 'Node.js', status: 'ok', detail: process.versions.node }
      : {
          id: 'node',
          title: 'Node.js',
          status: 'fail',
          detail: `${process.versions.node} (${MIN_NODE_TEXT}+ needed)`,
        },
  )
  const homeMode = mode(ctx.paths.home)
  const configMode = mode(ctx.paths.configFile)
  checks.push(
    configMode === null
      ? { id: 'files', title: 'Settings', status: 'fail', detail: 'not set up', fix: 'orcagram init' }
      : homeMode === 0o700 && configMode === 0o600
        ? { id: 'files', title: 'Settings', status: 'ok', detail: `${ctx.paths.home} (private)` }
        : {
            id: 'files',
            title: 'Settings',
            status: 'warn',
            detail: `permissions ${homeMode?.toString(8)} / ${configMode.toString(8)}; expected 700 / 600`,
            fix: `chmod 700 "${ctx.paths.home}" && chmod 600 "${ctx.paths.configFile}"`,
          },
  )
  const orca = configuredOrcaBin(ctx)
  checks.push(
    orca
      ? { id: 'orca.cli', title: 'Orca CLI', status: 'ok', detail: orca }
      : { id: 'orca.cli', title: 'Orca CLI', status: 'fail', detail: 'not found', fix: 'Install Orca' },
  )
  const runtime = installedRuntimeVersion(ctx.paths)
  checks.push(
    !runtime
      ? { id: 'runtime', title: 'Installed runtime', status: 'warn', detail: 'none', fix: 'orcagram start' }
      : runtime === ORCAGRAM_VERSION
        ? { id: 'runtime', title: 'Installed runtime', status: 'ok', detail: runtime }
        : {
            id: 'runtime',
            title: 'Installed runtime',
            status: 'warn',
            detail: `${runtime}, this CLI is ${ORCAGRAM_VERSION}`,
            fix: 'orcagram start (updates and restarts the service)',
          },
  )
  const service = serviceState()
  if (service.supported)
    checks.push(
      service.running
        ? { id: 'service', title: 'Background service', status: 'ok', detail: `launchd, pid ${service.pid}` }
        : {
            id: 'service',
            title: 'Background service',
            status: service.installed ? 'fail' : 'warn',
            detail: service.installed ? 'installed but not running' : 'not installed',
            fix: 'orcagram start',
          },
    )
  return checks
}

export async function runDoctor(ctx: Context, fix: boolean): Promise<void> {
  const checks = await localChecks(ctx)
  const health = await daemonHealth(ctx.client).catch((e: unknown) => {
    checks.push({
      id: 'daemon',
      title: 'Daemon',
      status: 'fail',
      detail: errorMessage(e),
      fix: 'orcagram restart',
    })
    return null
  })
  if (health) {
    checks.push({
      id: 'daemon',
      title: 'Daemon',
      status: 'ok',
      detail: `${health.version}, pid ${health.pid}`,
    })
    const remote = await ctx.client.doctor()
    checks.push(...remote.checks)
    const caller = collectCallerContext()
    if (caller.env.ORCA_PANE_KEY && health.configured) {
      const you = await ctx.client.whoami(caller)
      checks.push(
        you.sessionId
          ? {
              id: 'caller',
              title: 'This terminal',
              status: 'ok',
              detail: `${you.agentType} session in ${you.projectName ?? you.projectId ?? '?'} — replies reach it`,
            }
          : {
              id: 'caller',
              title: 'This terminal',
              status: 'warn',
              detail: `${you.projectName ?? 'no project'}; no agent session reported here yet`,
            },
      )
    } else
      checks.push({ id: 'caller', title: 'This terminal', status: 'skip', detail: 'not an Orca terminal' })
  } else if (!checks.some((x) => x.id === 'daemon'))
    checks.push({
      id: 'daemon',
      title: 'Daemon',
      status: 'fail',
      detail: 'not running',
      fix: 'orcagram start',
    })

  if (ctx.json) printJson(checks)
  else printChecks(checks)

  if (fix) await applyFixes(ctx, checks)
  if (checks.some((x) => x.status === 'fail')) process.exitCode = 1
}

async function applyFixes(ctx: Context, checks: Check[]): Promise<void> {
  const failed = (id: string) => checks.some((x) => x.id === id && x.status === 'fail')
  if (failed('telegram.webhook')) {
    const config = readConfigInput(ctx.paths.configFile)
    const telegram = (config?.telegram ?? {}) as { tokenSecret?: string; apiBaseUrl?: string }
    const token = defaultSecretStore(ctx.paths.home).get(telegram.tokenSecret ?? 'telegram-bot-token')
    if (token && (await confirm('Save the webhook settings to a backup and remove the webhook?'))) {
      const { backupFile, host } = await takeOverWebhook(
        createApi(token, telegram.apiBaseUrl),
        ctx.paths.backupDir,
      )
      out(`${c.green('✓')} Removed the webhook to ${host ?? '?'}; backup: ${backupFile}`)
    }
  }
  const plugin = checks.find((x) => x.id === 'orca.plugin')
  if (
    plugin &&
    plugin.status !== 'ok' &&
    (await confirm('Install the Orcagram plugin in Orca (resume sessions)?'))
  )
    await runPluginInstall(ctx)
  if (failed('orca.hooks')) {
    const orca = configuredOrcaBin(ctx)
    if (orca && (await confirm('Turn on Orca agent status hooks (orca agent hooks on)?'))) {
      const r = spawnSync(orca, ['agent', 'hooks', 'on'], { stdio: 'inherit' })
      if (r.status === 0) out(`${c.green('✓')} Orca agent hooks are on`)
    }
  }
}
