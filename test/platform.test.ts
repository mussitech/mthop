import assert from 'node:assert/strict'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { test } from 'node:test'
import { readProcessList } from '../src/monitor/processes.ts'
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
