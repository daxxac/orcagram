import { describe, expect, it } from 'vitest'
import { sqlite } from '../src/sqlite.js'

describe('sqlite()', () => {
  it('loads node:sqlite once and leaves process.emitWarning as it found it', () => {
    const emitWarning = process.emitWarning
    const first = sqlite()
    expect(typeof first.DatabaseSync).toBe('function')
    expect(sqlite()).toBe(first)
    expect(process.emitWarning).toBe(emitWarning)
  })
})
