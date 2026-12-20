import { ConfigSchema } from '@orcagram/core'
import { defaultSecretStore, readConfigInput } from '@orcagram/daemon'
import type { Context } from '../context.js'
import { daemonHealth } from '../context.js'
import { askSecret, interactive, readStdin, step } from '../ui.js'

/** The secret-store entry the `openai-api` voice engine reads its key from (`voice.apiKeySecret`). */
function apiKeySecret(ctx: Context): string {
  // The voice settings alone, with their defaults: setting a key needs no finished setup.
  return ConfigSchema.shape.voice.parse(readConfigInput(ctx.paths.configFile)?.voice).apiKeySecret
}

/**
 * `orcagram voice key`: stores the API key of the `openai-api` voice engine in the secret store
 * (the Keychain on macOS), where the background service reads it. Never printed or logged.
 */
export async function runVoiceKey(ctx: Context, fromStdin: boolean): Promise<void> {
  let key: string
  if (fromStdin) key = (await readStdin()).trim()
  else if (interactive()) key = (await askSecret('Speech API key: ')).trim()
  else throw new Error('A terminal is needed to type the key; pipe it with --stdin instead')
  if (!key) throw new Error('No key given; nothing was stored')
  const secrets = defaultSecretStore(ctx.paths.home)
  const name = apiKeySecret(ctx)
  secrets.set(name, key)
  step('ok', 'Speech API key stored', `${secrets.kind} ("${name}")`)
  // A running daemon reads secrets when it (re)loads its settings.
  if (await daemonHealth(ctx.client)) {
    await ctx.client.reload()
    step('ok', 'Orcagram', 'reloaded')
  }
}
