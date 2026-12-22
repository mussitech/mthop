import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import type { Bus } from '../src/bus.ts'
import { offerHandoff } from '../src/handoff.ts'
import { listen } from '../src/listen.ts'
import { busWithTwoSessions } from './helpers.ts'

const ALLOWED = { claude: ['claude-work'], other: ['claude-tech'] }

/** Answers the question about session "a" by typing `keys`. */
async function answer(bus: Bus, keys: string) {
  const input = Object.assign(new PassThrough(), { setRawMode: () => undefined })
  const output = new PassThrough()
  input.push(keys)
  const target = await offerHandoff(bus, 'a', ALLOWED, () => ({ input, output }))
  return { target, screen: String(output.read() ?? '') }
}

test('offers only the accounts allowed for this one, and only after a limit', async (t) => {
  const bus = busWithTwoSessions(t)
  bus.recordConversation('a', 'abc', null)
  assert.deepEqual(await answer(bus, '\r'), { target: undefined, screen: '' })

  bus.recordLimit('a', 'Resets 3pm\u001b[2J')
  const { target, screen } = await answer(bus, '\r')
  assert.equal(target, 'claude-work')
  assert.match(screen, /stopped at a limit of claude: Resets 3pm\[2J/)
  assert.doesNotMatch(screen, /claude-tech/)
  assert.equal((await answer(bus, '\u001b[B\r')).target, undefined)
  assert.equal((await answer(bus, '\u0003')).target, undefined)
})

test('tells who waits for a reply once, and holds messages until the session continues', async (t) => {
  const bus = busWithTwoSessions(t)
  const question = bus.ask('b', 'a', 'status?', -1)
  bus.receive('a')
  bus.recordLimit('a', 'limit')
  bus.recordLimit('a', 'limit')
  bus.remind('b')
  const notices = bus.receive('b')
  assert.equal(notices.length, 1)
  assert.match(notices[0]?.body ?? '', /stopped at a usage limit/)
  assert.equal(notices[0]?.replyTo, question.id)
  assert.equal(bus.peers()[0]?.status, 'limited')

  bus.send('b', 'a', 'later')
  const waiting = listen(bus, 'a')
  await new Promise((done) => setTimeout(done, 250))
  assert.equal(bus.history(1)[0]?.deliveredAt, null)
  bus.recordConversation('a', 'abc', null)
  assert.equal((await waiting)[0]?.body, 'later')
})
