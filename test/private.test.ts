import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Bus } from '../src/bus.ts'
import { readConfig, writeConfig } from '../src/config.ts'
import { DataFolder, isInside } from '../src/private.ts'
import { resumeFromBrief } from '../src/run.ts'
import { agyConversation, asked, deadPid, session, temporaryDirectory } from './helpers.ts'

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
      assert.throws(() => new Bus(DataFolder.resolve(directory)), refused)
      assert.throws(() => readConfig(DataFolder.resolve(directory)), refused)
      assert.throws(() => {
        writeConfig(DataFolder.resolve(directory), { accounts: {}, handoff: {} })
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
  const { path } = DataFolder.resolve(join(junction, 'data'))
  assert.equal(path, join(realpathSync.native(target), 'data'))
})

test('on Windows, refuses a link inside the data folder', windows, (t) => {
  const root = temporaryDirectory(t)
  const data = join(root, 'data')
  new Bus(DataFolder.resolve(data)).close()
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(elsewhere)
  makeJunction(t, elsewhere, join(data, 'briefs'))
  assert.throws(() => new Bus(DataFolder.resolve(data)), /is a link/)
  assert.throws(() => readConfig(DataFolder.resolve(data)), /is a link/)
})

test('keeps to the folder it resolved, wherever the same value would lead later', (t) => {
  const first = temporaryDirectory(t)
  const later = temporaryDirectory(t)
  const before = process.cwd()
  t.after(() => {
    process.chdir(before)
  })
  process.chdir(first)
  const folder = DataFolder.resolve('data')
  process.chdir(later)

  new Bus(folder).close()
  writeConfig(folder, { accounts: { 'claude-a': first }, handoff: {} })
  assert.deepEqual(readConfig(folder).accounts, { 'claude-a': first })
  for (const file of ['bus.db', 'config.json']) {
    assert.equal(existsSync(join(first, 'data', file)), true, file)
  }
  assert.deepEqual(readdirSync(later), [])
})

test('on Windows, writes no brief through a link made during the question', windows, async (t) => {
  const home = temporaryDirectory(t)
  // Found on PATH and never started, because the brief is refused first.
  writeFileSync(join(home, 'claude.exe'), '')
  // Each test file runs in its own process, so these need no restoring.
  process.env['PATH'] = home
  process.env['MTHOP_AGY_BRAIN'] = join(home, 'brain')
  agyConversation(join(home, 'brain'), 'id', [asked(0, 'the request')])
  const elsewhere = join(home, 'elsewhere')
  // Looks like the brief of a dead launcher, which is removed on the way to writing a new one: it
  // stays only when the link is refused before anything is done in `briefs`.
  const leftover = `${deadPid()}-leftover`
  mkdirSync(join(elsewhere, leftover), { recursive: true })
  const bus = new Bus(DataFolder.resolve(join(home, 'data')))
  t.after(() => {
    bus.close()
  })
  bus.register(session({ name: 'api', account: 'agy', cwd: home, pid: 0, conversation: 'id' }))

  const moved = resumeFromBrief(
    bus,
    'api',
    [
      { name: 'claude', tool: 'claude', home: undefined },
      { name: 'agy', tool: 'agy', home: undefined },
    ],
    'claude',
    { dangerous: false, prompt: undefined, extraArgs: [] },
    () => {
      makeJunction(t, elsewhere, join(bus.folder.path, 'briefs'))
      return Promise.resolve(true)
    },
  )
  await assert.rejects(moved, /is a link/)
  assert.deepEqual(readdirSync(elsewhere), [leftover])
})
