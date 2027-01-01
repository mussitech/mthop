import assert from 'node:assert/strict'
import { rmdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Bus } from '../src/bus.ts'
import { readConfig, writeConfig } from '../src/config.ts'
import { isInside } from '../src/private.ts'
import { temporaryDirectory } from './helpers.ts'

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
  { skip: process.platform !== 'win32' && 'POSIX modes keep the data folder private elsewhere' },
  (t) => {
    const shared = process.env['PUBLIC'] ?? 'C:\\Users\\Public'
    const junction = join(temporaryDirectory(t), 'link')
    symlinkSync(shared, junction, 'junction')
    // Takes away the link alone, so that the clean-up cannot reach what it leads to.
    t.after(() => {
      rmdirSync(junction)
    })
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
