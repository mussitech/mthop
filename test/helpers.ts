import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { PassThrough } from 'node:stream'
import { after, type TestContext } from 'node:test'
import { Bus, type Session } from '../src/bus.ts'
import { isInside } from '../src/private.ts'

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
  // On Windows mthop keeps data only inside the profile, wherever TEMP points.
  const root =
    process.platform === 'win32' ? join(userInfo().homedir, 'AppData', 'Local', 'Temp') : tmpdir()
  const directory = mkdtempSync(join(root, 'mthop-'))
  if (process.platform === 'win32') leftovers.push(directory)
  else {
    t.after(() => {
      remove(directory)
    })
  }
  return directory
}

/** Only the owner can get in: by its mode, or on Windows by being inside their own profile. */
export function assertPrivate(path: string): void {
  if (process.platform === 'win32') {
    const profile = realpathSync.native(userInfo().homedir)
    assert.ok(isInside(profile, realpathSync.native(path)), path)
    return
  }
  const stats = statSync(path)
  assert.equal(stats.mode & 0o777, stats.isDirectory() ? 0o700 : 0o600, path)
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
