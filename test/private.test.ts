import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, rmdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Bus } from '../src/bus.ts'
import { readConfig, writeConfig } from '../src/config.ts'
import { isInside, resolveDataFolder } from '../src/private.ts'
import { temporaryDirectory } from './helpers.ts'

const windows = {
  skip: process.platform !== 'win32' && 'POSIX modes keep the data folder private elsewhere',
}

function makeJunction(t: TestContext, target: string, junction: string): void {
  symlinkSync(target, junction, 'junction')
  // Takes away the link alone, so that the clean-up cannot reach what it leads to.
  t.after(() => {
    rmdirSync(junction)
  })
}

test('tells what is inside a Windows profile from what only looks like it', () => {
  const profile = 'C:\\Users\\ana'
  assert.equal(isInside(profile, 'c:\\users\\ANA\\.mthop'), true)
  assert.equal(isInside(profile, 'C:\\Users\\ana\\..data'), true)
  for (const outside of [
    profile,
    'C:\\Users',
    'C:\\Users\\ana2\\.mthop',
    'C:\\Users\\ana\\..\\bob\\.mthop',
    'D:\\Users\\ana\\.mthop',
    '\\\\server\\share\\.mthop',
  ]) {
    assert.equal(isInside(profile, outside), false, outside)
  }
})

test(
  'on Windows, keeps no data outside the profile, through a junction or a changed USERPROFILE',
  windows,
  (t) => {
    const shared = process.env['PUBLIC'] ?? 'C:\\Users\\Public'
    const junction = join(temporaryDirectory(t), 'link')
    makeJunction(t, shared, junction)
    // Each test file runs in its own process, so this needs no restoring.
    process.env['USERPROFILE'] = shared
    for (const directory of [join(shared, 'mthop-test'), join(junction, 'mthop-test')]) {
      const refused = /inside your Windows user folder/
      assert.throws(() => new Bus(directory), refused)
      assert.throws(() => readConfig(directory), refused)
      assert.throws(() => {
        writeConfig(directory, { accounts: {}, handoff: {} })
      }, refused)
    }
  },
)

test('on Windows, uses where a junction to the data folder really leads', windows, (t) => {
  const root = temporaryDirectory(t)
  const target = join(root, 'target')
  mkdirSync(target)
  const junction = join(root, 'link')
  makeJunction(t, target, junction)
  assert.equal(resolveDataFolder(join(junction, 'data')), join(realpathSync.native(target), 'data'))
})

test('on Windows, refuses a link inside the data folder', windows, (t) => {
  const root = temporaryDirectory(t)
  const data = join(root, 'data')
  new Bus(data).close()
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(elsewhere)
  makeJunction(t, elsewhere, join(data, 'briefs'))
  assert.throws(() => new Bus(data), /is a link/)
  assert.throws(() => readConfig(data), /is a link/)
})
