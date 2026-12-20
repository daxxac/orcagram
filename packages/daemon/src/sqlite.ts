import type * as Sqlite from 'node:sqlite'

const SQLITE_WARNING = 'SQLite is an experimental feature'

let loaded: typeof Sqlite | undefined

/**
 * Node's built-in SQLite, loaded on first use. Node 22 marks `node:sqlite` experimental and prints an
 * ExperimentalWarning when it loads, on every command; Orcagram depends on it on purpose (from the
 * version `MIN_NODE` names), so exactly that one warning is dropped while the module loads. Every
 * other warning still reaches `process.emitWarning`, which is restored right after.
 */
export function sqlite(): typeof Sqlite {
  if (loaded) return loaded
  const emitWarning = process.emitWarning
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const message = typeof warning === 'string' ? warning : warning.message
    if (message.startsWith(SQLITE_WARNING)) return
    ;(emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest)
  }) as typeof process.emitWarning
  try {
    loaded = process.getBuiltinModule('node:sqlite')
  } finally {
    process.emitWarning = emitWarning
  }
  return loaded
}
