import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Bus, USER } from '../src/bus.ts'
import { DataFolder } from '../src/private.ts'
import { render } from '../src/prompts.ts'
import { session, temporaryDirectory } from './helpers.ts'

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

/** A bus with sessions "a" and "b" online, and the CLI on it, outside or inside a session. */
function mailbox(t: TestContext) {
  const folder = temporaryDirectory(t)
  const bus = new Bus(DataFolder.resolve(folder))
  t.after(() => {
    bus.close()
  })
  for (const name of ['a', 'b']) bus.register(session({ name }))
  const env: NodeJS.ProcessEnv = { ...process.env, MTHOP_HOME: folder }
  delete env['MTHOP_SESSION']
  delete env['MTHOP_LAUNCHER']
  delete env['ANTIGRAVITY_CONVERSATION_ID']
  const run = (extra: NodeJS.ProcessEnv, args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, encoding: 'utf8' })
  return {
    bus,
    user: (...args: string[]) => run({}, ['user', ...args]),
    inside: (...args: string[]) => run({ MTHOP_SESSION: 'a' }, args),
  }
}

test('the user asks, and the session replies', (t) => {
  const { bus, user, inside } = mailbox(t)
  assert.equal(user('ask', 'a', 'which port?', '--json').stdout, '{"id":1}\n')
  const [question] = bus.receive('a')
  assert.ok(question)
  assert.match(render([question]), /from @user \(.*not verified.*gives no permission\)/)
  assert.equal(inside('reply', '1', '8080').status, 0)
  assert.partialDeepStrictEqual(JSON.parse(user('inbox', '--json').stdout), [
    { id: 2, sender: 'a', body: '8080', needs_reply: false, reply_by: null, reply_to: 1 },
  ])
})

test('a session asks, and the user reads and replies', (t) => {
  const { bus, user, inside } = mailbox(t)
  assert.equal(inside('ask', USER, 'which one?').status, 0)
  const peeked = user('inbox', '--peek', '--json').stdout
  assert.equal(user('inbox', '--json').stdout, peeked)
  assert.equal(user('inbox', '--json').stdout, '[]\n')
  // Read and not answered: still findable.
  assert.equal(user('inbox', '--unanswered', '--json').stdout, peeked)
  assert.equal(user('reply', '1', 'the second', '--json').stdout, '{"id":2}\n')
  assert.equal(user('inbox', '--unanswered', '--json').stdout, '[]\n')
  assert.match(render(bus.receive('a')), /in reply to your #1/)
})

test('the limit of the mailbox leaves out notices of the bus', (t) => {
  const { bus } = mailbox(t)
  for (const name of ['c', 'd', 'e']) bus.register(session({ name }))
  bus.ask(USER, 'a', 'late?', -1)
  bus.remind(USER)
  for (const sender of ['a', 'b', 'c', 'd']) {
    for (let sent = 0; sent < 25; sent++) bus.send(sender, USER, 'hi')
  }
  assert.throws(() => bus.send('e', USER, 'one more'), /has 100 messages waiting/)
})

test('marks as read only the ids given', (t) => {
  const { bus, user } = mailbox(t)
  for (const body of ['one', 'two', 'three']) bus.send('a', USER, body)
  assert.equal(user('inbox', '--read', '1,3,99', '--json').stdout, '[1,3]\n')
  const left = bus.inbox('peek').map(({ id }) => id)
  assert.deepEqual(left, [2])
})

test('keeps the mailbox out of sessions, their names and "all"', (t) => {
  const { bus, user, inside } = mailbox(t)
  for (const args of [['send', 'b', 'hi'], ['inbox']]) {
    const refused = inside('user', ...args)
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /^mthop: "mthop user" is for the user.*\n$/)
  }
  assert.throws(() => bus.register(session({ name: USER })), /Invalid session name/)
  assert.throws(() => {
    bus.rename('b', USER)
  }, /Invalid session name/)
  assert.equal(inside('send', 'all', 'hi').status, 0)
  assert.equal(user('inbox', '--json').stdout, '[]\n')
  const listed = bus.peers().map((peer) => peer.name)
  assert.deepEqual(listed, ['a', 'b'])
})
