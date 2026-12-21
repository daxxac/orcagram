// Builds the Orca plugin from one manifest, the repository's root `orca-plugin.json`, in two shapes:
// - the catalog entry: the repository itself, whose manifest runs `release/worker.mjs` (committed, so
//   Orca can install a release straight from its Git tag; a test checks it matches the sources);
// - the folder `orcagram plugin install` writes: that manifest and the worker side by side.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
/** The worker the root manifest runs, relative to the repository root. */
export const RELEASE_WORKER = 'packages/orca-plugin/release/worker.mjs'

/** The worker module, bundled from the sources. */
export async function buildWorker() {
  const result = await build({
    entryPoints: [path.join(here, 'src', 'worker.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    minifySyntax: true,
    keepNames: true,
    legalComments: 'eof',
    write: false,
    absWorkingDir: here,
    logLevel: 'warning',
  })
  return result.outputFiles[0].text
}

/** The installed folder's files, in memory: `{ 'orca-plugin.json': string, 'worker.mjs': string }`. */
export async function buildPluginFiles() {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'orca-plugin.json'), 'utf8'))
  if (manifest.main !== RELEASE_WORKER) throw new Error(`orca-plugin.json must run ${RELEASE_WORKER}`)
  // The icon and cover are the catalog's: a folder on this Mac shows Orca's default art.
  const { icon: _icon, cover: _cover, screenshots: _screenshots, ...rest } = manifest
  const folder = { ...rest, main: 'worker.mjs' }
  return { 'orca-plugin.json': `${JSON.stringify(folder, null, 2)}\n`, 'worker.mjs': await buildWorker() }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const files = await buildPluginFiles()
  fs.mkdirSync(path.dirname(path.join(root, RELEASE_WORKER)), { recursive: true })
  fs.writeFileSync(path.join(root, RELEASE_WORKER), files['worker.mjs'])
  const out = path.join(here, 'dist')
  fs.mkdirSync(out, { recursive: true })
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(out, name), text)
  console.log(`${RELEASE_WORKER}; ${path.relative(process.cwd(), out)}: orca-plugin.json, worker.mjs`)
}
