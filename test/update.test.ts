import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  compareVersions,
  fetchLatestVersion,
  installVersion,
  isValidVersion,
  runUpdate,
} from '../src/update.ts'
import { temporaryDirectory } from './helpers.ts'

test('isValidVersion accepts strict semver and rejects invalid values', () => {
  assert.equal(isValidVersion('0.1.5'), true)
  assert.equal(isValidVersion('1.2.3-beta.1'), true)
  assert.equal(isValidVersion('10.20.30-alpha-2'), true)
  assert.equal(isValidVersion('v0.1.5'), false)
  assert.equal(isValidVersion('0.1'), false)
  assert.equal(isValidVersion('0.1.5;rm -rf /'), false)
  assert.equal(isValidVersion('0.1.5--..'), false)
  assert.equal(isValidVersion('0.1.5-.1'), false)
  assert.equal(isValidVersion('0.1.5-01'), false)
  assert.equal(isValidVersion('1.0.0-alpha..1'), false)
  assert.equal(isValidVersion('01.2.3'), false)
  assert.equal(isValidVersion(''), false)
  assert.equal(isValidVersion('latest'), false)
})

test('installVersion rejects invalid semver without spawning npm', async () => {
  await assert.rejects(() => installVersion('0.1.5;whoami'), /Invalid version/)
  await assert.rejects(() => installVersion('1.0.0--..'), /Invalid version/)
})

test('compareVersions handles core versions and prereleases', () => {
  assert.equal(compareVersions('0.1.5', '0.1.5'), 0)
  assert.equal(compareVersions('0.1.4', '0.1.5'), -1)
  assert.equal(compareVersions('0.2.0', '0.1.9'), 1)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
  assert.equal(compareVersions('0.1.5-alpha.1', '0.1.5'), -1)
  assert.equal(compareVersions('0.1.5', '0.1.5-alpha.1'), 1)
  assert.equal(compareVersions('0.1.5-alpha.2', '0.1.5-alpha.10'), -1)
  assert.equal(compareVersions('0.1.5-alpha.1', '0.1.5-beta.1'), -1)
  assert.equal(compareVersions('0.1.5-1', '0.1.5-alpha'), -1)
})

test('fetchLatestVersion handles ok, HTTP error, bad payload and network error', async () => {
  const okFetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify({ version: '0.2.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )) as typeof fetch
  assert.equal(await fetchLatestVersion(okFetch), '0.2.0')

  const httpErr = (() => Promise.resolve(new Response('nope', { status: 503 }))) as typeof fetch
  await assert.rejects(() => fetchLatestVersion(httpErr), /HTTP 503/)

  const badJson = (() => Promise.resolve(new Response('not-json', { status: 200 }))) as typeof fetch
  await assert.rejects(() => fetchLatestVersion(badJson), /invalid response/)

  const badVersion = (() =>
    Promise.resolve(
      new Response(JSON.stringify({ version: '0.2.0 && whoami' }), { status: 200 }),
    )) as typeof fetch
  await assert.rejects(() => fetchLatestVersion(badVersion), /invalid version/)

  const netErr = (() => Promise.reject(new Error('offline'))) as typeof fetch
  await assert.rejects(() => fetchLatestVersion(netErr), /offline/)
})

test('runUpdate handles up-to-date, ahead, --check, install, error and local checkout', async (t) => {
  const installedRoot = temporaryDirectory(t)
  const gitRoot = temporaryDirectory(t)
  mkdirSync(join(gitRoot, '.git'))

  const collect = () => {
    const stdout: string[] = []
    const stderr: string[] = []
    return {
      stdout,
      stderr,
      out: (line: string) => void stdout.push(line),
      err: (line: string) => void stderr.push(line),
    }
  }

  // Up to date
  {
    const log = collect()
    const code = await runUpdate({
      currentVersion: '0.1.5',
      packageRoot: gitRoot,
      checkOnly: false,
      fetchLatest: () => Promise.resolve('0.1.5'),
      out: log.out,
      err: log.err,
    })
    assert.equal(code, 0)
    assert.deepEqual(log.stdout, ['mthop 0.1.5 is already up to date.'])
  }

  // Ahead of npm
  {
    const log = collect()
    const code = await runUpdate({
      currentVersion: '0.2.0',
      packageRoot: installedRoot,
      checkOnly: false,
      fetchLatest: () => Promise.resolve('0.1.5'),
      out: log.out,
      err: log.err,
    })
    assert.equal(code, 0)
    assert.deepEqual(log.stdout, ['mthop 0.2.0 is ahead of npm (0.1.5).'])
  }

  // Check only (works inside git checkout too)
  {
    const log = collect()
    let installed = false
    const code = await runUpdate({
      currentVersion: '0.1.5',
      packageRoot: gitRoot,
      checkOnly: true,
      fetchLatest: () => Promise.resolve('0.1.6'),
      install: () => {
        installed = true
        return Promise.resolve(0)
      },
      out: log.out,
      err: log.err,
    })
    assert.equal(code, 0)
    assert.equal(installed, false)
    const command = process.platform === 'win32' ? 'npm install -g mthop@0.1.6' : 'mthop update'
    assert.deepEqual(log.stdout, [`Update available: 0.1.5 -> 0.1.6. Run "${command}" to install.`])
  }

  // Refuses installing inside local git checkout
  await assert.rejects(
    () =>
      runUpdate({
        currentVersion: '0.1.5',
        packageRoot: gitRoot,
        checkOnly: false,
        fetchLatest: () => Promise.resolve('0.1.6'),
      }),
    /git pull && npm run build/,
  )

  // Successful install
  {
    const log = collect()
    let installedVersion = ''
    const code = await runUpdate({
      currentVersion: '0.1.5',
      packageRoot: installedRoot,
      checkOnly: false,
      fetchLatest: () => Promise.resolve('0.1.6'),
      install: (version) => {
        installedVersion = version
        return Promise.resolve(0)
      },
      out: log.out,
      err: log.err,
    })
    assert.equal(code, 0)
    assert.equal(installedVersion, '0.1.6')
    assert.deepEqual(log.stdout, ['Updating mthop 0.1.5 -> 0.1.6...', 'Updated mthop to 0.1.6.'])
  }

  // Installer failure
  {
    const log = collect()
    const code = await runUpdate({
      currentVersion: '0.1.5',
      packageRoot: installedRoot,
      checkOnly: false,
      fetchLatest: () => Promise.resolve('0.1.6'),
      install: () => Promise.resolve(2),
      out: log.out,
      err: log.err,
    })
    assert.equal(code, 2)
    assert.match(log.stderr[0] ?? '', /npm install -g mthop@0\.1\.6/)
  }
})

test('CLI refuses mthop update inside MTHOP_SESSION and ANTIGRAVITY_CONVERSATION_ID', () => {
  const cliPath = join(process.cwd(), 'src', 'cli.ts')

  const fromClaude = spawnSync(process.execPath, [cliPath, 'update', '--check'], {
    env: { ...process.env, MTHOP_SESSION: 'api', ANTIGRAVITY_CONVERSATION_ID: '' },
    encoding: 'utf8',
  })
  assert.equal(fromClaude.status, 1)
  assert.match(fromClaude.stderr, /outside a session/)

  const fromAgy = spawnSync(process.execPath, [cliPath, 'update', '--check'], {
    env: { ...process.env, MTHOP_SESSION: '', ANTIGRAVITY_CONVERSATION_ID: 'conv-123' },
    encoding: 'utf8',
  })
  assert.equal(fromAgy.status, 1)
  assert.match(fromAgy.stderr, /outside a session/)
})
