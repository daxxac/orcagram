import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureApiToken } from '../src/config-file.js'

let dir: string
let file: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-token-'))
  file = path.join(dir, 'api-token')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('ensureApiToken', () => {
  it('creates a 0600 token once and returns the same one afterwards', () => {
    const token = ensureApiToken(file)
    expect(token.length).toBeGreaterThanOrEqual(32)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(ensureApiToken(file)).toBe(token)
  })

  it('tightens an existing token file that others can read', () => {
    const token = 'a'.repeat(40)
    fs.writeFileSync(file, `${token}\n`)
    fs.chmodSync(file, 0o644)
    expect(ensureApiToken(file)).toBe(token)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it('refuses a token file that is a symbolic link', () => {
    const elsewhere = path.join(dir, 'elsewhere')
    fs.writeFileSync(elsewhere, 'b'.repeat(40), { mode: 0o644 })
    fs.symlinkSync(elsewhere, file)
    expect(() => ensureApiToken(file)).toThrow(/symbolic link/)
    expect(fs.statSync(elsewhere).mode & 0o777).toBe(0o644)
  })
})
