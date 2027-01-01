import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Bus } from '../src/bus.ts'
import { DataFolder } from '../src/private.ts'
import { run } from '../src/run.ts'
import { ensureAgyShim } from '../src/tools/agy.ts'
import { temporaryDirectory } from './helpers.ts'

const WINDOWS = {
  timeout: 60_000,
  skip: process.platform !== 'win32' && 'cli.test.ts covers the sh shim and stand-ins elsewhere',
}

test('on Windows, the agy shim runs paths as written and leaves another file', WINDOWS, (t) => {
  const root = temporaryDirectory(t)
  const binDir = join(root, 'bin')
  const odd = join(root, 'a %PATH% & ^ b')
  for (const directory of [binDir, odd]) mkdirSync(directory)
  const cliPath = join(odd, 'cli.js')
  writeFileSync(cliPath, 'console.log(process.argv[2]); process.exit(7)')
  const target = join(binDir, 'mthop.cmd')

  ensureAgyShim({ binDir, nodePath: process.execPath, cliPath })
  const quoted = (path: string) => `"${path.replaceAll('%', '%%')}"`
  assert.equal(
    readFileSync(target, 'utf8'),
    `@echo off\r\nrem Managed by mthop so agy sessions can run mthop with a minimal PATH.\r\nsetlocal DisableDelayedExpansion\r\n${quoted(process.execPath)} ${quoted(cliPath)} %* & call exit /b %%errorlevel%%\r\n`,
  )
  const ran = spawnSync('cmd.exe', ['/d', '/c', target, 'peers'], { encoding: 'utf8' })
  assert.equal(ran.stdout.trim(), 'peers', ran.stderr)
  assert.equal(ran.status, 7)

  writeFileSync(target, '@echo off\r\necho custom\r\n')
  ensureAgyShim({ binDir, nodePath: process.execPath, cliPath })
  assert.equal(readFileSync(target, 'utf8'), '@echo off\r\necho custom\r\n')
})

test('on Windows, run starts a tool and hands it the bus', WINDOWS, async (t) => {
  const root = temporaryDirectory(t)
  const bin = join(root, 'bin')
  mkdirSync(bin)
  // A copy of Node stands in for agy: the script given before mthop's arguments is what it runs.
  copyFileSync(process.execPath, join(bin, 'agy.exe'))
  const script = join(root, 'agy.cjs')
  const report = join(root, 'report.json')
  writeFileSync(
    script,
    `require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify([process.env.MTHOP_HOME, process.env.MTHOP_SESSION])); process.exit(7)`,
  )
  // Each test file runs in its own process, so this needs no restoring.
  process.env['PATH'] = bin
  process.env['MTHOP_AGY_BIN'] = bin
  const bus = new Bus(DataFolder.resolve(join(root, 'bus')))
  t.after(() => {
    bus.close()
  })

  const ended = await run(bus, {
    account: { name: 'agy', tool: 'agy', home: undefined },
    project: root,
    name: 'api',
    agent: undefined,
    replace: false,
    dangerous: false,
    prompt: undefined,
    extraArgs: [script],
  })

  assert.equal(ended.exitCode, 7)
  assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')), [bus.folder.path, 'api'])
  assert.match(readFileSync(join(bin, 'mthop.cmd'), 'utf8'), /Managed by mthop/)
})
