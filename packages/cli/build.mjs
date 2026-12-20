// Bundles the CLI, daemon and MCP server into one self-contained file: the published package has
// no runtime dependencies, and `orcagram init` copies this file into Orcagram's data directory.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { buildPluginFiles } from '../orca-plugin/build.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

export async function buildBundle(outfile = path.join(here, 'dist', 'orcagram.mjs')) {
  const result = await build({
    entryPoints: [path.join(here, 'src', 'bin.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22.13',
    minifySyntax: true,
    // Keep function and class names: bundled libraries compare constructor names (node-fetch
    // checks `signal.constructor.name === 'AbortSignal'`), and stack traces stay readable.
    keepNames: true,
    legalComments: 'eof',
    metafile: true,
    define: {
      __ORCAGRAM_BUNDLE__: 'true',
      // The Orca plugin travels inside the CLI: `orcagram plugin install` writes it out.
      __ORCAGRAM_PLUGIN_FILES__: JSON.stringify(await buildPluginFiles()),
    },
    // tr46 (grammy → node-fetch → whatwg-url) imports Node's deprecated built-in punycode; bundle the
    // userland Punycode.js that Node recommends instead (same API), so no DEP0040 warning is printed.
    alias: { punycode: 'punycode/punycode.js' },
    // Only the from-sources path of `pluginFiles()` imports the plugin build (and esbuild with it).
    external: ['@orcagram/orca-plugin/build'],
    banner: {
      // Some bundled CommonJS dependencies call require(); give them one.
      js: "import { createRequire as __orcagramCreateRequire } from 'node:module';\nconst require = __orcagramCreateRequire(import.meta.url);",
    },
    absWorkingDir: here,
    logLevel: 'warning',
  })
  fs.chmodSync(outfile, 0o755)
  return { outfile, bytes: fs.statSync(outfile).size, modules: Object.keys(result.metafile.inputs).length }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { outfile, bytes, modules } = await buildBundle()
  console.log(
    `${path.relative(process.cwd(), outfile)}  ${(bytes / 1024).toFixed(0)} KiB from ${modules} modules`,
  )
}
