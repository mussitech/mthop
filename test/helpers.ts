import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import type { PassThrough } from 'node:stream'
import { after, type TestContext } from 'node:test'
import { Bus, type Session } from '../src/bus.ts'

/** Windows does not delete open files, and a test closes its bus after its other cleanups. */
const leftovers: string[] = []
if (process.platform === 'win32') {
  after(() => {
    for (const directory of leftovers) remove(directory)
  })
}

function remove(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 10 })
}

export function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'mthop-'))
  if (process.platform === 'win32') leftovers.push(directory)
  else {
    t.after(() => {
      remove(directory)
    })
  }
  return directory
}

/** Reads the access list without mthop's own code: my SID, the owner, then who is allowed in. */
const READ_ACCESS = `
$path = $env:MTHOP_TEST_PATH
$kind = if ([System.IO.Directory]::Exists($path)) { [System.IO.Directory] } else { [System.IO.File] }
$acl = $kind::GetAccessControl($path)
$sid = [System.Security.Principal.SecurityIdentifier]
[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl.GetOwner($sid).Value
$acl.GetAccessRules($true, $true, $sid) | Where-Object { $_.AccessControlType -eq 'Allow' } | ForEach-Object { $_.IdentityReference.Value }
`

/** Only the owner can get in, apart from SYSTEM and Administrators on Windows. */
export function assertPrivate(path: string): void {
  if (process.platform !== 'win32') {
    const stats = statSync(path)
    assert.equal(stats.mode & 0o777, stats.isDirectory() ? 0o700 : 0o600, path)
    return
  }
  const env: NodeJS.ProcessEnv = { ...process.env, MTHOP_TEST_PATH: path }
  // Inherited from PowerShell 7, it keeps Windows PowerShell from loading its own modules.
  delete env['PSModulePath']
  const encoded = Buffer.from(READ_ACCESS, 'utf16le').toString('base64')
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
  const output = execFileSync('powershell.exe', args, { env, encoding: 'utf8' })
  const [me = '', owner = '', ...allowed] = output.trim().split(/\r?\n/)
  const trusted = [me, 'S-1-5-18', 'S-1-5-32-544']
  assert.ok(allowed.includes(me), `${path}: no access for its user`)
  assert.deepEqual(
    [owner, ...allowed].filter((sid) => !trusted.includes(sid)),
    [],
    path,
  )
}

let second = 0

/** When agy made an entry. */
export function madeAt(at: number): { created_at: string } {
  return { created_at: new Date(at * 1000).toISOString() }
}

/** One entry of the file agy saves a conversation in, by default newer than the one before. */
export function step(index: number, type: string, content?: string, more: object = {}): object {
  const source =
    type === 'USER_INPUT'
      ? 'USER_EXPLICIT'
      : type === 'PLANNER_RESPONSE' || type === 'GENERIC'
        ? 'MODEL'
        : 'SYSTEM'
  const made = madeAt(++second)
  return { step_index: index, source, type, status: 'DONE', ...made, content, ...more }
}

export function asked(index: number, text: string): object {
  const content = `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nhidden\n</ADDITIONAL_METADATA>`
  return step(index, 'USER_INPUT', content)
}

/** Saves a conversation the way agy does, and returns its file. */
export function agyConversation(brain: string, id: string, entries: object[]): string {
  const logs = join(brain, id, '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  const file = join(logs, 'transcript_full.jsonl')
  writeFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''))
  return file
}

/** A session that is online unless `fields` say otherwise. */
export function session(fields: Partial<Session>): Session {
  const none = { agent: null, conversation: null, transcript: null, limit: null }
  return { name: 'c', account: 'claude', cwd: '/', pid: process.pid, ...none, ...fields }
}

/** A bus with sessions "a" and "b" online. */
export function busWithTwoSessions(t: TestContext): Bus {
  const bus = new Bus(temporaryDirectory(t))
  t.after(() => {
    bus.close()
  })
  for (const name of ['a', 'b']) {
    bus.register(session({ name }))
  }
  return bus
}

/** The pid of a process that has already ended. */
export function deadPid(): number {
  return spawnSync(process.execPath, ['--version']).pid
}

/** Everything written to a stream so far. Newer Node versions read one chunk at a time. */
export function written(stream: PassThrough): string {
  let text = ''
  stream.setEncoding('utf8')
  for (;;) {
    const chunk: unknown = stream.read()
    if (typeof chunk !== 'string') return text
    text += chunk
  }
}
