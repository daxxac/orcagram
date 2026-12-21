import { readConfigInput } from '@orcagram/daemon'
import { resolveOrcaBin } from '@orcagram/orca-adapter'
import type { Context } from '../context.js'
import { daemonHealth } from '../context.js'
import { installPlugin, otherOrcagramPlugins, writePluginFolder } from '../plugin.js'
import { c, confirm, interactive, out, printJson, step } from '../ui.js'

/** The `orca` CLI Orcagram is configured to use (`host.orcaBin`), else the one found on this machine. */
export function configuredOrcaBin(ctx: Context): string | null {
  const host = (readConfigInput(ctx.paths.configFile)?.host ?? {}) as { orcaBin?: string }
  return resolveOrcaBin(host.orcaBin)
}

/** How long the freshly enabled worker gets to reach the daemon before we report. */
const CONNECT_TIMEOUT_MS = 20_000

/**
 * `orcagram plugin install`: writes the Orcagram plugin for Orca into Orcagram's data folder and
 * installs it in Orca. Orca shows what the plugin may do, and only the person at the terminal can
 * approve that: there is no flag for it, and without a terminal to ask in nothing is approved.
 */
export async function runPluginInstall(ctx: Context): Promise<void> {
  const orca = configuredOrcaBin(ctx)
  if (!orca) throw new Error('The Orca CLI was not found: install Orca, or set host.orcaBin in config.json')
  const [installed] = await otherOrcagramPlugins(orca)
  if (installed) {
    // A second copy would run a second bridge to the same daemon.
    step('ok', 'Orca plugin', `${installed} is already installed (from Orca's plugin catalog or Git)`)
    return waitForBridge(ctx, installed)
  }
  const { dir } = await writePluginFolder(ctx.paths)
  let outcome = await installPlugin(orca, dir)
  if (outcome.status === 'approval') {
    const { request } = outcome
    if (!interactive()) {
      if (ctx.json) printJson({ status: 'approval_required', ...request })
      else {
        out(`Orca asks you to approve ${request.pluginKey} ${request.version}; it will be able to:`)
        for (const grant of request.grants) out(`  • ${grant}`)
        out('Run `orcagram plugin install` in a terminal to review and approve it.')
      }
      process.exitCode = 3
      return
    }
    out(`${c.bold('Orca asks you to approve')} ${request.pluginKey} ${request.version}. It will be able to:`)
    for (const grant of request.grants) out(`  • ${grant}`)
    if (!(await confirm('Approve and install?'))) {
      out(c.dim('Nothing was installed.'))
      return
    }
    outcome = await installPlugin(orca, dir, request.fingerprint)
    if (outcome.status === 'approval')
      throw new Error(
        'Orca asked for approval again: the plugin changed meanwhile; run the command once more',
      )
  }
  step('ok', 'Orca plugin installed', outcome.pluginKey)
  return waitForBridge(ctx, outcome.pluginKey)
}

/** Reports whether the plugin `pluginKey` has reached the running daemon. */
async function waitForBridge(ctx: Context, pluginKey: string): Promise<void> {
  if (!(await daemonHealth(ctx.client))) {
    step('skip', 'Bridge', 'Orcagram is not running; the plugin connects once it starts (`orcagram start`)')
    return
  }
  const deadline = Date.now() + CONNECT_TIMEOUT_MS
  while (Date.now() < deadline) {
    if ((await ctx.client.status()).host.bridge) {
      step('ok', 'Bridge', 'connected: /resume works and agent status reaches Telegram at once')
      return
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  step('warn', 'Bridge', `not connected yet: check \`orca plugin logs ${pluginKey}\``)
  process.exitCode = 1
}
