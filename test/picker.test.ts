import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { pick } from '../src/picker.ts'
import { written } from './helpers.ts'

const DOWN = '\u001b[B'
const UP = '\u001b[A'

/** Types `keys` into a picker of three rows. */
async function choose(...keys: string[]) {
  const modes: boolean[] = []
  const input = Object.assign(new PassThrough(), {
    setRawMode: (mode: boolean) => modes.push(mode),
  })
  const output = new PassThrough()
  const choice = pick(input, output, ['Title'], ['one', 'two', 'three'])
  for (const key of keys) input.push(key)
  const index = await choice
  assert.deepEqual(modes, [true, false])
  assert.equal(input.isPaused(), true)
  return { index, screen: written(output) }
}

test('chooses with the arrow keys and wraps around', async () => {
  assert.equal((await choose('\r')).index, 0)
  const { index, screen } = await choose(DOWN, '\r')
  assert.equal(index, 1)
  assert.match(screen, /> two/)
  assert.equal((await choose(UP, '\r')).index, 2)
})

test('ctrl+c cancels and gives the terminal back', async () => {
  const { index, screen } = await choose('\u0003')
  assert.equal(index, undefined)
  assert.ok(screen.endsWith('\u001b[?25h\u001b[?7h'))
})
