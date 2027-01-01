import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { findAccounts, findTool, pickAccount, requireTool } from '../src/accounts.ts'
import { temporaryDirectory } from './helpers.ts'

test('finds Claude config directories and agy, and nothing that only looks like one', (t) => {
  const home = temporaryDirectory(t)
  for (const name of ['.claude-work', '.claude-shared', 'bin']) {
    mkdirSync(join(home, name))
  }
  writeFileSync(join(home, '.claude-work', '.claude.json'), '{}')
  const ending = process.platform === 'win32' ? '.exe' : ''
  for (const tool of ['claude', 'agy']) writeFileSync(join(home, 'bin', `${tool}${ending}`), '')

  const accounts = findAccounts(home, join(home, 'bin'), { 'claude-far': '/elsewhere' })
  assert.deepEqual(accounts, [
    { name: 'claude', tool: 'claude', home: undefined },
    { name: 'claude-far', tool: 'claude', home: '/elsewhere' },
    { name: 'claude-work', tool: 'claude', home: join(home, '.claude-work') },
    { name: 'agy', tool: 'agy', home: undefined },
  ])
  assert.equal(pickAccount(accounts, 'work').name, 'claude-work')
  assert.throws(
    () => pickAccount(accounts, 'nope'),
    /You have: claude, claude-far, claude-work, agy\. To add one/,
  )
})

test(
  'on Windows, takes a program over an npm script, and does not run the script',
  { skip: process.platform !== 'win32' && 'program and script endings exist only on Windows' },
  (t) => {
    const root = temporaryDirectory(t)
    const npm = join(root, 'npm')
    const native = join(root, 'native')
    for (const directory of [npm, native]) mkdirSync(directory)
    for (const name of ['claude', 'claude.cmd']) writeFileSync(join(npm, name), '')
    writeFileSync(join(native, 'claude.exe'), '')

    const both = [npm, native].join(delimiter)
    assert.equal(findTool('claude', both), join(native, 'claude.exe'))
    // Each test file runs in its own process, so this needs no restoring.
    process.env['PATH'] = npm
    assert.throws(() => requireTool('claude'), /only cmd\.exe runs/)
  },
)

test(
  'on Windows, never takes a tool that the project brings along',
  {
    skip: process.platform !== 'win32' && 'drive letters and quoted PATH entries are Windows only',
  },
  (t) => {
    const project = temporaryDirectory(t)
    const tools = join(project, 'tools')
    const quoted = join(temporaryDirectory(t), 'a;b')
    for (const directory of [tools, quoted]) mkdirSync(directory)
    for (const directory of [project, tools, quoted]) {
      writeFileSync(join(directory, 'claude.exe'), '')
    }
    const before = process.cwd()
    process.chdir(project)
    t.after(() => {
      process.chdir(before)
    })

    // All of these lead into the project from where mthop runs, the last two without a drive letter.
    const relative = ['', '.', 'tools', `${project.slice(0, 2)}tools`, tools.slice(2)]
    // Two separators with no server name after them are on the current drive too.
    relative.push(String.raw`\\`, String.raw`\\\tools`)
    assert.equal(findTool('claude', relative.join(delimiter)), undefined)
    assert.equal(findTool('claude', `"${quoted}"`), join(quoted, 'claude.exe'))
  },
)
