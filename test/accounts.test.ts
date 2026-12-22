import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { findAccounts, pickAccount } from '../src/accounts.ts'
import { temporaryDirectory } from './helpers.ts'

test('finds Claude config directories and agy, and nothing that only looks like one', (t) => {
  const home = temporaryDirectory(t)
  for (const name of ['.claude-work', '.claude-shared', 'bin']) {
    mkdirSync(join(home, name))
  }
  writeFileSync(join(home, '.claude-work', '.claude.json'), '{}')
  for (const tool of ['claude', 'agy']) writeFileSync(join(home, 'bin', tool), '')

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
