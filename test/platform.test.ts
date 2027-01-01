import assert from 'node:assert/strict'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { test } from 'node:test'
import type { Letter } from '../src/bus.ts'
import { readProcessList } from '../src/monitor/processes.ts'
import { introduction, render } from '../src/prompts.ts'
import { installVersion } from '../src/update.ts'
import { temporaryDirectory } from './helpers.ts'

test('on Windows, starts neither ps nor npm, which the current folder could supply', async (t) => {
  // Nothing to be found: should a guard be missing, no real npm installs anything.
  process.env['PATH'] = temporaryDirectory(t)
  let started = 0
  const count = () => {
    started++
  }
  subscribe('child_process', count)
  t.after(() => unsubscribe('child_process', count))
  t.mock.property(process, 'platform', 'win32')

  assert.deepEqual(await readProcessList(), [])
  await assert.rejects(installVersion('0.0.1'), /does not run npm on Windows/)
  assert.equal(started, 0)
})

test('on Windows, never tells an agent to pass a text as an argument', (t) => {
  t.mock.property(process, 'platform', 'win32')
  const question: Letter = {
    id: 5,
    sender: 'a',
    recipient: 'b',
    body: 'ready?',
    sentAt: 0,
    deliveredAt: null,
    needsReply: true,
    replyTo: null,
    replyBy: 0,
  }
  for (const said of [introduction('b'), render([question])]) {
    assert.doesNotMatch(said, /mthop (ask|send|reply) \S+ (?!-)/)
    assert.match(said, /mthop reply \S+ -/)
  }
  const said = introduction('b')
  for (const quote of ['\u2018', '\u2019', '\u201A', '\u201B']) {
    assert.ok(said.includes(quote), `U+${quote.charCodeAt(0).toString(16)} is not named`)
  }
})
