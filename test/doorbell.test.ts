import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Bus } from '../src/bus.ts'
import { openDoorbell, ring } from '../src/doorbell.ts'
import { listen } from '../src/listen.ts'
import { deadPid, session, temporaryDirectory } from './helpers.ts'

/** Far beyond the time limit of a test, so that only a wake-up can end the wait. */
const NEVER_MS = 600_000
const LIMIT = { timeout: 30_000 }

function busIn(t: TestContext) {
  const directory = temporaryDirectory(t)
  const bus = new Bus(directory)
  t.after(() => {
    bus.close()
  })
  for (const name of ['a', 'b']) bus.register(session({ name }))
  return { bus, directory }
}

/** A process listening on a socket named after its own pid, as a listener does. */
async function listener(t: TestContext, folder: string) {
  const script = `require('node:net').createServer().listen(
    require('node:path').join(process.argv[1], process.pid + '.sock'), () => console.log())`
  const child = spawn(process.execPath, ['-e', script, folder])
  t.after(() => child.kill('SIGKILL'))
  await once(child.stdout, 'data')
  return { child, socket: join(folder, `${String(child.pid)}.sock`) }
}

test('a ring wakes the listener, even one that came before it waited', LIMIT, async (t) => {
  const { bus, directory } = busIn(t)
  bus.startListening('b', process.pid)
  const doorbell = await openDoorbell(directory)
  t.after(() => {
    doorbell.close()
  })
  // Nothing is written to the bus from here on, so only the socket can end the waits.
  await ring(directory, 'b')
  await sleep(100)
  await doorbell.wait(NEVER_MS)
  const waiting = doorbell.wait(NEVER_MS)
  await ring(directory, 'b')
  await waiting
})

test('a listener receives what a sender that does not ring committed', LIMIT, async (t) => {
  const { bus, directory } = busIn(t)
  const waiting = listen(bus, 'b', directory)
  await sleep(100)
  bus.send('a', 'b', 'quiet')
  assert.equal((await waiting)[0]?.body, 'quiet')
  assert.equal(existsSync(join(directory, 'wake', `${process.pid}.sock`)), false)
})

test('removes only the sockets that dead listeners left', LIMIT, async (t) => {
  const { directory } = busIn(t)
  const folder = join(directory, 'wake')
  mkdirSync(folder)
  const dead = await listener(t, folder)
  const alive = await listener(t, folder)
  dead.child.kill('SIGKILL')
  await once(dead.child, 'exit')
  const notASocket = join(folder, `${deadPid()}.sock`)
  writeFileSync(notASocket, '')
  const doorbell = await openDoorbell(directory)
  doorbell.close()
  assert.equal(existsSync(dead.socket), false)
  assert.equal(existsSync(alive.socket), true)
  assert.equal(existsSync(notASocket), true)
})
