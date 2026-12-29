import assert from 'node:assert/strict'
import { test } from 'node:test'
import { identifyAgy } from '../src/terminal.ts'

test('identifyAgy periodically refreshes title, tracks renames and tolerates busy errors', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const writes: string[] = []
  const out = { isTTY: true, write: (text: string) => void writes.push(text) }
  let name = 'alpha'
  let shouldThrow = false

  const forget = identifyAgy(
    name,
    '/proj',
    out,
    {},
    () => {
      if (shouldThrow) throw new Error('SQLITE_BUSY')
      return name
    },
    15,
  )

  try {
    assert.equal(writes[0], '\u001b[22;0t\u001b]0;alpha\u0007')
    t.mock.timers.tick(30)
    assert.ok(
      writes.slice(1).some((entry) => entry === '\u001b]0;alpha\u0007'),
      'expected periodic OSC 0 refresh',
    )

    // Rename with control characters must be sanitized via oneLine.
    name = 'beta\u0007\nrenamed'
    t.mock.timers.tick(15)
    assert.equal(writes.at(-1), '\u001b]0;beta renamed\u0007')

    // Transient error keeps the last known title instead of throwing.
    shouldThrow = true
    const countBefore = writes.length
    t.mock.timers.tick(15)
    assert.equal(writes.length, countBefore + 1)
    assert.equal(writes.at(-1), '\u001b]0;beta renamed\u0007')
  } finally {
    forget(false)
  }

  // forget(false) stops the interval and does not emit POP_TITLE.
  const afterStop = writes.length
  assert.ok(!writes.includes('\u001b[23;0t'))
  t.mock.timers.tick(60)
  assert.equal(writes.length, afterStop)
})

test('identifyAgy forget(true) stops the interval and emits POP_TITLE once', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const writes: string[] = []
  const out = { isTTY: true, write: (text: string) => void writes.push(text) }
  const forget = identifyAgy('alpha', '/proj', out, {}, () => 'alpha', 15)

  t.mock.timers.tick(30)
  forget(true)
  forget(true)
  const popCount = writes.filter((entry) => entry === '\u001b[23;0t').length
  assert.equal(popCount, 1)

  const countAfter = writes.length
  t.mock.timers.tick(60)
  assert.equal(writes.length, countAfter)
})
