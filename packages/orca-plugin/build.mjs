// Builds the plugin folder Orca installs: the manifest and one self-contained worker module.
// `orcagram plugin install` writes these two files out and runs `orca plugin install <dir>`.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))

/** The plugin's files, in memory: `{ 'orca-plugin.json': string, 'worker.mjs': string }`. */
export async function buildPluginFiles() {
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
  const manifest = fs.readFileSync(path.join(here, 'orca-plugin.json'), 'utf8')
  return { 'orca-plugin.json': manifest, 'worker.mjs': result.outputFiles[0].text }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = path.join(here, 'dist')
  fs.mkdirSync(out, { recursive: true })
  for (const [name, text] of Object.entries(await buildPluginFiles()))
    fs.writeFileSync(path.join(out, name), text)
  console.log(`${path.relative(process.cwd(), out)}: orca-plugin.json, worker.mjs`)
}
