import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { TestContext } from 'node:test'
import { Bus, type Session } from '../src/bus.ts'

export function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'mthop-'))
  t.after(() => {
    rmSync(directory, { recursive: true, force: true })
  })
  return directory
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
