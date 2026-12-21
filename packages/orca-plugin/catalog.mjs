// Records the committed plugin as a release in the repository's `orca-catalog.json`, the file Orca's
// community catalog reads to find a plugin kept in a subfolder. Run it after committing a new plugin
// version, commit the catalog, then tag that commit `vX.Y.Z`:
//   node packages/orca-plugin/catalog.mjs
// The release entry (commit, content hash, …) is what Orca itself computes: `orca plugin release-entry`.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const catalogFile = path.join(root, 'orca-catalog.json')
/** Orca keeps at most 32 releases of a plugin in a catalog. */
const MAX_RELEASES = 32

const orca = process.env.ORCA_BIN ?? 'orca'
const { result } = JSON.parse(
  execFileSync(orca, ['plugin', 'release-entry', here, '--json'], { cwd: root, encoding: 'utf8' }),
)
const manifest = JSON.parse(fs.readFileSync(path.join(here, 'orca-plugin.json'), 'utf8'))
const owner = new URL(manifest.repository).pathname.split('/')[1].toLowerCase()

const catalog = fs.existsSync(catalogFile)
  ? JSON.parse(fs.readFileSync(catalogFile, 'utf8'))
  : {
      $schema:
        'https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-catalog.v2.schema.json',
      catalogVersion: 2,
      name: manifest.name,
      owner,
      plugins: [],
    }
const id = `${owner}.${manifest.id}`
const previous = catalog.plugins.find((p) => p.id === id)
const entry = {
  id,
  source: { kind: 'git', url: `${manifest.repository}.git`, ref: 'main', path: result.sourcePath },
  description: manifest.description,
  categories: ['integrations', 'commands'],
  releases: [
    result.entry,
    ...(previous?.releases ?? []).filter((r) => r.version !== result.entry.version),
  ].slice(0, MAX_RELEASES),
}
catalog.plugins = [entry, ...catalog.plugins.filter((p) => p.id !== id)]
fs.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`)
console.log(`orca-catalog.json: ${id} ${result.entry.version} at ${result.entry.commit.slice(0, 7)}`)
