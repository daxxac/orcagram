import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { LocalApiClient, parseLocalApiUrl } from '../src/client.js'
import { resolvePaths } from '../src/paths.js'

describe('ORCAGRAM_API_URL', () => {
  it('accepts loopback addresses with an explicit port', () => {
    expect(parseLocalApiUrl('http://127.0.0.1:47321')).toEqual({ host: '127.0.0.1', port: 47321 })
    expect(parseLocalApiUrl('http://127.0.0.1:47321/')).toEqual({ host: '127.0.0.1', port: 47321 })
    expect(parseLocalApiUrl('http://localhost:8080')).toEqual({ host: 'localhost', port: 8080 })
  })

  it('refuses anything that would send the bearer token off this machine or unencrypted elsewhere', () => {
    for (const url of [
      'http://example.com:47321',
      'http://10.0.0.5:47321',
      'http://[::1]:47321', // the daemon does not listen on IPv6
      'http://127.0.0.1.nip.io:47321',
      'https://127.0.0.1:47321',
      'http://127.0.0.1',
      'http://user:pw@127.0.0.1:47321',
      'http://127.0.0.1:47321/v1',
      'not a url',
    ])
      expect(() => parseLocalApiUrl(url), url).toThrow(/ORCAGRAM_API_URL/)
  })

  it('is applied by LocalApiClient.forPaths before any token is read', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-client-'))
    try {
      const paths = resolvePaths({ env: { ORCAGRAM_HOME: home } })
      expect(() =>
        LocalApiClient.forPaths(paths, {
          ORCAGRAM_API_URL: 'http://attacker.example:80',
          ORCAGRAM_API_TOKEN: 'x'.repeat(40),
        }),
      ).toThrow(/not the address the daemon listens on/)
      const client = LocalApiClient.forPaths(paths, {
        ORCAGRAM_API_URL: 'http://127.0.0.1:47321',
        ORCAGRAM_API_TOKEN: 'x'.repeat(40),
      })
      expect(client.endpoint).toEqual({ kind: 'tcp', host: '127.0.0.1', port: 47321, token: 'x'.repeat(40) })
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('refuses to send a request to a socket path that is not the user’s own socket', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'og-client-'))
    try {
      const socketPath = path.join(home, 'orcagram.sock')
      fs.writeFileSync(socketPath, '')
      await expect(new LocalApiClient({ kind: 'socket', socketPath }).health()).rejects.toMatchObject({
        code: 'forbidden',
      })
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
