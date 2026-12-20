import readline from 'node:readline'
import type { Check } from '@orcagram/shared'

const useColor = process.stdout.isTTY === true && !process.env.NO_COLOR

function paint(code: number) {
  return (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text)
}

export const c = {
  bold: paint(1),
  dim: paint(2),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  blue: paint(34),
  cyan: paint(36),
}

export const mark = {
  ok: c.green('✓'),
  warn: c.yellow('!'),
  fail: c.red('✗'),
  skip: c.dim('–'),
}

export function out(line = ''): void {
  process.stdout.write(`${line}\n`)
}

export function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

export function printJson(value: unknown): void {
  out(JSON.stringify(value, null, 2))
}

export function printChecks(checks: Check[]): void {
  for (const check of checks) {
    out(`${mark[check.status]} ${c.bold(check.title)} ${c.dim('—')} ${check.detail}`)
    if (check.fix && check.status !== 'ok') out(`    ${c.dim('fix:')} ${check.fix}`)
  }
}

export function step(status: Check['status'], title: string, detail = ''): void {
  out(`${mark[status]} ${title}${detail ? ` ${c.dim('—')} ${detail}` : ''}`)
}

/** Plain table: columns padded to their widest cell. */
export function table(rows: string[][]): void {
  const visible = (s: string) => s.replace(/\u001b\[\d+m/g, '').length
  const widths: number[] = []
  for (const row of rows)
    for (const [i, cell] of row.entries()) widths[i] = Math.max(widths[i] ?? 0, visible(cell))
  for (const row of rows)
    out(
      row
        .map((cell, i) => (i === row.length - 1 ? cell : cell + ' '.repeat(widths[i]! - visible(cell))))
        .join('  ')
        .trimEnd(),
    )
}

export function interactive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true
}

export async function ask(question: string, fallback = ''): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await new Promise<string>((resolve) => rl.question(question, resolve))
    return answer.trim() || fallback
  } finally {
    rl.close()
  }
}

export async function confirm(question: string, defaultYes = false): Promise<boolean> {
  if (!interactive()) return false
  const answer = (await ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} `)).toLowerCase()
  if (!answer) return defaultYes
  return answer === 'y' || answer === 'yes' || answer === 'д' || answer === 'да'
}

/** Reads a secret from the terminal without echoing it. */
export async function askSecret(question: string): Promise<string> {
  if (!interactive())
    throw new Error('A terminal is needed to type the token; pipe it with --token-stdin instead')
  process.stdout.write(question)
  const stdin = process.stdin
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')
  return new Promise((resolve, reject) => {
    let value = ''
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup()
          process.stdout.write('\n')
          resolve(value.trim())
          return
        }
        if (ch === '\u0003') {
          cleanup()
          process.stdout.write('\n')
          reject(new Error('Cancelled'))
          return
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1)
        else value += ch
      }
    }
    const cleanup = () => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
    }
    stdin.on('data', onData)
  })
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}
