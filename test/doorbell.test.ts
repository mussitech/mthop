import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, Server } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { Bus } from '../src/bus.ts'
import { openDoorbell, ring } from '../src/doorbell.ts'
import { listen } from '../src/listen.ts'
import { DataFolder } from '../src/private.ts'
import { deadPid, session, temporaryDirectory } from './helpers.ts'

/** Far beyond the time limit of a test, so that only a wake-up can end the wait. */
const NEVER_MS = 600_000
const LIMIT = { timeout: 30_000 }
const SOCKET = {
  ...LIMIT,
  skip: process.platform === 'win32' && 'there is no socket on Windows yet',
}

function busIn(t: TestContext) {
  const directory = temporaryDirectory(t)
  const bus = new Bus(DataFolder.resolve(directory))
  t.after(() => {
    bus.close()
  })
  for (const name of ['a', 'b']) bus.register(session({ name }))
  return { bus, directory }
}

/** Returns as soon as the condition holds. The time limit of the test ends it otherwise. */
async function until(t: TestContext, holds: () => boolean) {
  while (!holds()) await nextTurn(undefined, { signal: t.signal })
}

function permissions(path: string): number {
  return statSync(path).mode & 0o777
}

/** The socket of a listener that was killed, named after its pid. */
async function leftover(t: TestContext, folder: string): Promise<string> {
  const script = `require('node:net').createServer().listen(
    require('node:path').join(process.argv[1], process.pid + '.sock'), () => console.log())`
  const child = spawn(process.execPath, ['-e', script, folder])
  t.after(() => child.kill('SIGKILL'))
  await once(child.stdout, 'data')
  child.kill('SIGKILL')
  await once(child, 'exit')
  return join(folder, `${String(child.pid)}.sock`)
}

test('a ring wakes the listener, even one that came before it waited', SOCKET, async (t) => {
  const { bus, directory } = busIn(t)
  bus.startListening('b', process.pid)
  const doorbell = await openDoorbell(bus.folder)
  t.after(() => {
    doorbell.close()
  })
  assert.equal(permissions(join(directory, 'wake')), 0o700)
  assert.equal(permissions(join(directory, 'wake', `${process.pid}.sock`)), 0o600)
  // Nothing is written to the bus from here on, so only the socket can end the waits.
  const events = t.mock.method(Server.prototype, 'emit')
  await ring(bus, 'b')
  // The mock types the name as that of the last overload of `emit` alone.
  const emitted = () => events.mock.calls.map((call): string => call.arguments[0])
  await until(t, () => emitted().includes('connection'))
  await doorbell.wait(NEVER_MS)
  const waiting = doorbell.wait(NEVER_MS)
  await ring(bus, 'b')
  await waiting
})

const WATCH = {
  ...LIMIT,
  skip:
    process.platform === 'win32' &&
    'Windows may report a write to an open file late, so the watch alone need not fire there',
}

test('a listener receives what a sender that does not ring committed', WATCH, async (t) => {
  const { bus, directory } = busIn(t)
  // The regular check never comes, so only the watch of the bus can end the wait.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // Lets a listener that was never woken end, so that a failure does not hang the run.
  t.after(() => {
    t.mock.timers.tick(NEVER_MS)
  })
  const looks = t.mock.method(bus, 'receive')
  const waiting = listen(bus, 'b')
  await until(t, () => looks.mock.callCount() > 0)
  bus.send('a', 'b', 'quiet')
  assert.equal((await waiting)[0]?.body, 'quiet')
  assert.equal(existsSync(join(directory, 'wake', `${process.pid}.sock`)), false)
})

test('removes only the sockets that dead listeners left', SOCKET, async (t) => {
  const { bus, directory } = busIn(t)
  const folder = join(directory, 'wake')
  mkdirSync(folder)
  const dead = await leftover(t, folder)
  // Refuses like a dead one, but a live process has its pid.
  const ofLivePid = join(folder, `${String(process.ppid)}.sock`)
  renameSync(await leftover(t, folder), ofLivePid)
  // Named after a dead pid, but someone answers.
  const answering = join(folder, `${String(deadPid())}.sock`)
  const server = createServer().listen(answering)
  t.after(() => server.close())
  await once(server, 'listening')
  const notASocket = join(folder, `${String(deadPid())}.sock`)
  writeFileSync(notASocket, '')
  const doorbell = await openDoorbell(bus.folder)
  doorbell.close()
  assert.equal(existsSync(dead), false)
  assert.equal(existsSync(ofLivePid), true)
  assert.equal(existsSync(answering), true)
  assert.equal(existsSync(notASocket), true)
})

test('a path that was taken over during the knock is left alone', SOCKET, async (t) => {
  const { bus, directory } = busIn(t)
  const folder = join(directory, 'wake')
  mkdirSync(folder)
  const path = await leftover(t, folder)
  // The sweep is already knocking on the old socket when this call returns.
  const opening = openDoorbell(bus.folder)
  unlinkSync(path)
  writeFileSync(path, '')
  const doorbell = await opening
  doorbell.close()
  assert.equal(existsSync(path), true)
})

test('a linked folder gets no socket, and its target stays untouched', SOCKET, async (t) => {
  const directory = temporaryDirectory(t)
  const target = temporaryDirectory(t)
  chmodSync(target, 0o755)
  symlinkSync(target, join(directory, 'wake'))
  const doorbell = await openDoorbell(DataFolder.resolve(directory))
  t.after(() => {
    doorbell.close()
  })
  assert.deepEqual(readdirSync(target), [])
  assert.equal(permissions(target), 0o755)
})
