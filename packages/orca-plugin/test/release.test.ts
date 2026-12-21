import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildPluginFiles, buildWorker, RELEASE_WORKER } from '../build.mjs'

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('the plugin release', () => {
  it('commits the worker built from the current sources (run `pnpm --filter @orcagram/orca-plugin build`)', async () => {
    expect(fs.readFileSync(path.join(here, RELEASE_WORKER), 'utf8')).toBe(await buildWorker())
  })

  it('installs from a folder with the same manifest, the worker beside it and no catalog art', async () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(here, 'orca-plugin.json'), 'utf8'))
    const folder = JSON.parse((await buildPluginFiles())['orca-plugin.json'])
    const { icon, cover, main, ...shared } = catalog
    expect(fs.existsSync(path.join(here, icon))).toBe(true)
    expect(fs.existsSync(path.join(here, cover.path))).toBe(true)
    expect(main).toBe(RELEASE_WORKER)
    expect(folder).toEqual({ ...shared, main: 'worker.mjs' })
    // The plugin and Orcagram are released together.
    const cli = JSON.parse(fs.readFileSync(path.join(here, '..', 'cli', 'package.json'), 'utf8'))
    expect(catalog.version).toBe(cli.version)
  })
})
