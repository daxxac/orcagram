import { afterEach, describe, expect, it } from 'vitest'
import { clearRegisteredSecrets, redactSecrets, registerSecret } from '../src/redact.js'

const R = '‹redacted›'

/**
 * A fake vendor token, built from parts so this file never holds one whole: secret scanners
 * (GitHub push protection, gitleaks, …) would otherwise take the fixtures for leaked credentials.
 */
const fake = (prefix: string, rest: string) => prefix + rest

afterEach(() => clearRegisteredSecrets())

describe('redactSecrets', () => {
  it('hides registered values wherever they appear', () => {
    registerSecret('plain-local-api-token-0123456789')
    expect(redactSecrets('token is plain-local-api-token-0123456789.')).toBe(`token is ${R}.`)
  })

  it('hides the password of credentials in a URL and keeps the rest', () => {
    expect(redactSecrets('DB at postgres://app:s3cr3t-pw@db.internal:5432/main ok')).toBe(
      'DB at postgres://app:***@db.internal:5432/main ok',
    )
    expect(redactSecrets('git clone https://oauth2:abc.def@gitlab.example.com/x.git')).toBe(
      'git clone https://oauth2:***@gitlab.example.com/x.git',
    )
    expect(redactSecrets('redis://:only-password@cache:6379')).toBe('redis://:***@cache:6379')
    // A password may contain `@`: everything up to the last `@` of the authority is hidden.
    expect(redactSecrets('ftp://u:p@ss@host/file and mail@example.com')).toBe(
      'ftp://u:***@host/file and mail@example.com',
    )
  })

  it('leaves quoted lists of URLs and addresses alone', () => {
    const text = '["http://h:80","a@b.c"] <http://h:80>,<a@b.c> \'http://h:80\',\'a@b.c\''
    expect(redactSecrets(text)).toBe(text)
  })

  it('hides credentials by name in env files, YAML, JSON and code, whatever the name length', () => {
    expect(redactSecrets('{"password":"hunter2hunter2","user":"bob"}')).toBe(`{"password":${R},"user":"bob"}`)
    expect(redactSecrets("{'api_key': 'abc123def456'}")).toBe(`{'api_key': ${R}}`)
    expect(redactSecrets('DB_PASSWORD=hunter2 PORT=5432')).toBe(`DB_PASSWORD=${R} PORT=5432`)
    expect(redactSecrets('github_token: abcdef')).toBe(`github_token: ${R}`)
    const long = `MY_${'VERY_'.repeat(20)}LONG_SERVICE_ACCESS_KEY`
    expect(redactSecrets(`${long}=abcdef`)).toBe(`${long}=${R}`)
    // A credential inside the value of another name is still found.
    expect(redactSecrets('opts: password=hunter2')).toBe(`opts: password=${R}`)
    // Hyphenated names (HTTP headers, YAML), and passwords with punctuation, whole.
    expect(redactSecrets('curl -H "X-Api-Key: abcd1234efgh5678" https://x')).toBe(
      `curl -H "X-Api-Key: ${R}" https://x`,
    )
    expect(redactSecrets('private-key: abcdef\naccess-key: 123456')).toBe(
      `private-key: ${R}\naccess-key: ${R}`,
    )
    expect(redactSecrets('DB_PASSWORD=Xy,z9;tail next')).toBe(`DB_PASSWORD=${R} next`)
  })

  it('hides a private key whose END line is missing', () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0123456789abcdef\nmore'
    expect(redactSecrets(`cat id_rsa\n${key}`)).toBe(`cat id_rsa\n${R}`)
    expect(
      redactSecrets(
        '-----BEGIN PRIVATE KEY-----\nAAA\n-----BEGIN PRIVATE KEY-----\nBBB\n-----END PRIVATE KEY-----\nafter',
      ),
    ).toBe(`${R}${R}\nafter`)
  })

  it('hides vendor tokens that follow a hyphen', () => {
    expect(redactSecrets(`-${fake('sk-', 'ant-api03-abcdefghijklmnop0123')}`)).toBe(`-${R}`)
    expect(redactSecrets(`key-${fake('sk-', 'proj-abcdefghijklmnop0123')}`)).toBe(`key-${R}`)
    expect(redactSecrets(`x-${fake('xo', 'xb-1234567890-abcdefghij')}`)).toBe(`x-${R}`)
    expect(redactSecrets(`-${fake('dcap_', '0123456789abcdefghijKLMN')}`)).toBe(`-${R}`)
  })

  it('hides JSON Web Tokens', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
    expect(redactSecrets(`cookie session=${jwt}; Path=/`)).toBe(`cookie session=${R}; Path=/`)
  })

  it('hides GitHub, Slack, AWS and Telegram tokens', () => {
    const cases = [
      fake('ghp_', '0123456789abcdefghijABCDEFGHIJ012345'),
      fake('gho_', '0123456789abcdefghijABCDEFGHIJ012345'),
      fake('github_pat_', '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz'),
      fake('xo', 'xb-1234567890-0987654321-AbCdEfGhIjKlMnOp'),
      fake('xoxe.xo', 'xp-1-Mi0yLTEyMzQ1Njc4OTAtMTIzNDU2'),
      fake('AKIA', 'IOSFODNN7EXAMPLE'),
      fake('ASIA', 'IOSFODNN7EXAMPLE'),
      fake('1234567890:', 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0'),
    ]
    for (const token of cases) expect(redactSecrets(`value ${token} end`)).toBe(`value ${R} end`)
  })

  it('hides bearer credentials in Authorization headers', () => {
    expect(redactSecrets('Authorization: Bearer abcdef0123456789xyz')).toBe(`Authorization: Bearer ${R}`)
  })

  it('leaves ordinary text, URLs and code alone', () => {
    const text = [
      'Build finished in 12.4s: 128 tests passed, 0 failed.',
      'Open http://localhost:3000/dashboard or https://example.com:8443/a?b=c#d',
      'mail me at someone@example.com, see https://github.com/acme/shop/pull/42',
      'const ratio = a.b.c; // eyJ is just a prefix here',
      'time 12:30:45, ratio 16:9, git sha 1a2b3c4d5e6f7a8b9c0d',
      'AKIA is a prefix too short, xox-not-a-token, ghp_short',
    ].join('\n')
    expect(redactSecrets(text)).toBe(text)
  })

  it('runs in linear time on adversarial input for every rule', () => {
    const n = 500_000
    const inputs: Record<string, string> = {
      urlScheme: 'a.'.repeat(n / 2),
      urlPassword: `a://:${':@'.repeat(n / 2)}`,
      urlUser: `a://${'b'.repeat(n)}`,
      jwt: 'eyJ-'.repeat(n / 4),
      jwtSegments: 'eyJaaaaa.'.repeat(n / 9),
      name: 'TOKEN'.repeat(n / 5),
      longName: `${'a'.repeat(n)}=`,
      nameValue: 'TOKEN="\''.repeat(n / 8),
      nameChain: 'a='.repeat(n / 2),
      credentialChain: 'password='.repeat(n / 9),
      jsonKeys: '"password":"'.repeat(n / 12),
      separators: `a${' '.repeat(n)}`,
      pem: '-----BEGIN PRIVATE KEY-----'.repeat(n / 27),
      pemBody: `-----BEGIN PRIVATE KEY-----${'A'.repeat(n)}`,
      urlQuoted: '"a://b:c","'.repeat(n / 11),
      openai: 'sk-'.repeat(n / 3),
      githubPat: 'github_pat_'.repeat(n / 11),
      slack: 'xoxb-'.repeat(n / 5),
      orca: 'dcap_'.repeat(n / 5),
      bearer: 'Bearer token '.repeat(n / 13),
      telegram: 'bot1234567:'.repeat(n / 11),
    }
    for (const [rule, input] of Object.entries(inputs)) {
      const started = performance.now()
      redactSecrets(input)
      expect(performance.now() - started, rule).toBeLessThan(100)
    }
  })
})
