import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Bus, MAX_PENDING, type Session } from '../src/bus.ts'
import { fields } from '../src/config.ts'
import { DataFolder } from '../src/private.ts'
import { ensureAgyShim } from '../src/tools/agy.ts'
import { agyConversation, asked, session, temporaryDirectory } from './helpers.ts'

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

/** For tests with stand-in tools, which only POSIX systems can run. */
const posix = {
  skip:
    process.platform === 'win32' &&
    'the stand-ins for the tools are shebang scripts, which Windows cannot execute',
}

/** A home with two Claude accounts, and stand-ins for the real tools running `script`. */
function machine(t: TestContext, script: string) {
  const home = temporaryDirectory(t)
  const bin = join(home, 'bin')
  for (const name of ['.claude', '.claude-work', 'bin', 'project']) mkdirSync(join(home, name))
  writeFileSync(join(home, '.claude-work', '.claude.json'), '{}')
  for (const tool of ['claude', 'agy']) {
    writeFileSync(join(bin, tool), `#!${process.execPath}\n${script}`)
    chmodSync(join(bin, tool), 0o755)
    // Windows runs no shebang script. An empty program lets mthop find the tool there.
    if (process.platform === 'win32') writeFileSync(join(bin, `${tool}.exe`), '')
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    MTHOP_HOME: join(home, 'bus'),
    PATH: [bin, process.env['PATH']].join(delimiter),
    CLAUDE_CONFIG_DIR: '/leaked',
  }
  delete env['MTHOP_SESSION']
  delete env['MTHOP_LAUNCHER']
  delete env['ANTIGRAVITY_CONVERSATION_ID']
  delete env['MTHOP_AGY_BIN']
  delete env['ANTHROPIC_API_KEY']
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' })
  return { env, cli, project: join(home, 'project'), home }
}

const REPORT = `console.log(JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(),
  home: process.env.CLAUDE_CONFIG_DIR ?? null, session: process.env.MTHOP_SESSION,
})); process.exit(7)`

test('run starts Claude on the chosen account and returns its exit code', posix, (t) => {
  const { cli, project, home } = machine(t, REPORT)
  const result = cli(
    'run',
    'work',
    '-a',
    'lead',
    '-p',
    project,
    '--dangerous',
    'do it',
    '--',
    '--model',
    'x',
  )
  assert.equal(result.status, 7, result.stderr)
  const report = JSON.parse(result.stdout) as { args: string[]; home: string; session: string }
  assert.equal(report.home, join(home, '.claude-work'))
  assert.equal(report.session, 'project-claude-work')
  assert.equal(report.args[report.args.indexOf('--agent') + 1], 'lead')
  assert.ok(report.args.includes('--dangerously-skip-permissions'))
  assert.deepEqual(report.args.slice(-4), ['--model', 'x', '--', 'do it'])
  const settings = JSON.parse(report.args[report.args.indexOf('--settings') + 1] ?? '') as {
    hooks: object
  }
  assert.deepEqual(Object.keys(settings.hooks), [
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
    'StopFailure',
  ])
})

test('run never skips permissions unasked, and does not leak another account', posix, (t) => {
  const { cli, project } = machine(t, REPORT)
  for (const account of ['claude', 'agy']) {
    const { stdout } = cli('run', account, '-p', project)
    assert.doesNotMatch(stdout, /dangerously/)
    if (account === 'claude') assert.match(stdout, /"home":null/)
  }
})

test('run explains what is wrong with its arguments', (t) => {
  const { cli, project } = machine(t, REPORT)
  const cases: [string[], RegExp][] = [
    [[], /Choose an account/],
    [['nope'], /No account named/],
    [['claude', '-p', '/does/not/exist'], /No such project/],
    [['claude', '-p', project, '--', '--settings=x'], /cannot be passed on/],
    [['claude', '--bogus'], /Unknown option/],
  ]
  for (const [args, message] of cases) {
    const result = cli('run', ...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, message)
    assert.doesNotMatch(result.stderr, /\n\s+at /)
  }
})

test('the hook wakes a running session with the message', posix, async (t) => {
  const { cli, env, project } = machine(t, 'setTimeout(() => {}, 60_000)')
  const session = spawn(process.execPath, [CLI, 'run', 'work', '-p', project, '-n', 'api'], {
    env,
  })
  t.after(() => session.kill())
  const hook = await waitForHook(env, cli)

  assert.match(cli('send', 'api', 'schema', 'changed').stdout, /^Sent #1 to api\.$/m)
  const [stderr, code] = await Promise.all([
    text(hook.stderr),
    new Promise((done) => hook.on('exit', done)),
  ])
  assert.equal(code, 2)
  assert.match(stderr, /from a terminal \(.*answer here\):\n> schema changed/)
})

/**
 * Leaves a listener nothing but the ring: no watch of the bus, and its regular check comes too late
 * for the test. It says on stderr when it has looked and starts to wait.
 */
const ONLY_RINGS = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  fs.watch = () => { throw new Error('no watch') }
  syncBuiltinESMExports()
  const later = globalThis.setTimeout
  globalThis.setTimeout = (done, ms) => {
    if (ms !== 1000) return later(done, ms)
    process.stderr.write('waiting')
    return later(done, 600_000)
  }
`)}`

test(
  'a question and its reply ring the listener that waits for them',
  { timeout: 30_000 },
  async (t) => {
    const stand = machine(t, '')
    const { env } = stand
    for (const name of ['a', 'b']) closedSession(stand, { name, pid: process.pid })
    const as = (name: string) => ({
      env: { ...env, MTHOP_SESSION: name },
      encoding: 'utf8' as const,
    })
    const waitingFor = async (name: string) => {
      const child = spawn(process.execPath, ['--import', ONLY_RINGS, CLI, 'listen'], as(name))
      t.after(() => child.kill())
      const output = text(child.stdout)
      // Node may warn on stderr first, so look for the word itself.
      let said = ''
      while (!said.includes('waiting')) {
        said += String(await once(child.stderr, 'data', { signal: t.signal }))
      }
      return { child, output }
    }
    const received = async ({ child, output }: Awaited<ReturnType<typeof waitingFor>>) => {
      await once(child, 'exit', { signal: t.signal })
      return await output
    }

    const asked = await waitingFor('b')
    spawnSync(process.execPath, [CLI, 'ask', 'b', 'ready?'], as('a'))
    assert.match(await received(asked), /> ready\?/)

    const answered = await waitingFor('a')
    spawnSync(process.execPath, [CLI, 'reply', '1', 'yes'], as('b'))
    assert.match(await received(answered), /> yes/)
  },
)

test('resume continues the conversation on another account and leaves the original', posix, (t) => {
  // This stand-in saves a conversation and reports it the way Claude Code does.
  const { cli, project, home } = machine(
    t,
    `const fs = require('node:fs'), { spawn } = require('node:child_process')
    const args = process.argv.slice(2), home = process.env.CLAUDE_CONFIG_DIR ?? process.env.HOME + '/.claude'
    const file = home + '/projects/slug/abc.jsonl'
    if (args.includes('--resume')) {
      console.log(args[args.indexOf('--resume') + 1], args.includes('lead'), fs.readFileSync(file, 'utf8'))
    } else {
      fs.mkdirSync(home + '/projects/slug/abc', { recursive: true })
      fs.writeFileSync(file, 'history')
      fs.writeFileSync(home + '/projects/slug/abc/result.txt', 'extra')
      const hook = spawn(process.execPath, [${JSON.stringify(CLI)}, 'hook'], { stdio: ['pipe', 'ignore', 'inherit'] })
      hook.stdin.end(JSON.stringify({ session_id: 'abc', transcript_path: file }))
      setTimeout(() => hook.kill(), 1000)
    }`,
  )
  assert.match(cli('resume', 'api').stderr, /No session named/)
  cli('run', 'claude', '-a', 'lead', '-p', project, '-n', 'api')
  assert.match(cli('resume', 'api', '--on', 'agy').stderr, /needs your yes.*in a terminal/)

  assert.equal(cli('resume', 'api', '--on', 'work').stdout, 'abc true history\n')
  const copy = join(home, '.claude-work', 'projects', 'slug')
  assert.equal(readFileSync(join(copy, 'abc', 'result.txt'), 'utf8'), 'extra')
  assert.equal(readFileSync(join(home, '.claude/projects/slug/abc.jsonl'), 'utf8'), 'history')
  assert.match(cli('peers').stdout, /api +offline +claude-work/)
})

/** Reports the settings it was started with, and saves a conversation that stops at no limit. */
const SETTINGS_REPORT = `const fs = require('node:fs')
const args = process.argv.slice(2), value = args[args.indexOf('--settings') + 1]
const isFile = !value.startsWith('{')
console.log(JSON.stringify({
  file: isFile ? value : null,
  mode: isFile ? fs.statSync(value).mode & 0o777 : null,
  settings: JSON.parse(isFile ? fs.readFileSync(value, 'utf8') : value),
}))`

const ADDED = { hooks: [{ type: 'command', command: 'true' }] }

test('--merge-settings adds hooks to those of mthop, in a private file', posix, (t) => {
  const { cli, project, home } = machine(t, SETTINGS_REPORT)
  const file = join(home, 'hooks.json')
  writeFileSync(file, JSON.stringify({ hooks: { Stop: [ADDED], PreToolUse: [ADDED] } }))
  const report = (...args: string[]) => {
    const { stdout, stderr } = cli(...args)
    assert.ok(stdout, stderr)
    const read = fields(JSON.parse(stdout))
    const hooks = Object.fromEntries(fields(fields(read.get('settings')).get('hooks')))
    return { file: read.get('file'), mode: read.get('mode'), hooks }
  }

  const plain = report('run', 'claude', '-p', project, '-n', 'plain')
  assert.equal(plain.file, null)
  const merged = report('run', 'claude', '-p', project, '-n', 'api', '--merge-settings', file)
  const own = plain.hooks
  const stop: unknown = own['Stop']
  assert.ok(Array.isArray(stop))
  const ownStop: unknown[] = stop
  assert.deepEqual(merged.hooks, { ...own, Stop: [...ownStop, ADDED], PreToolUse: [ADDED] })
  assert.equal(merged.mode, 0o600)
  assert.ok(typeof merged.file === 'string')
  assert.equal(existsSync(merged.file), false)
  const failed = cli('run', 'claude', '--merge-settings', file, '--', '--settings=x')
  assert.notEqual(failed.status, 0)
  assert.deepEqual(readdirSync(join(home, 'bus', 'settings')), [])

  const agy = cli('run', 'agy', '--merge-settings', file)
  assert.notEqual(agy.status, 0)
  assert.match(agy.stderr, /cannot run/)
  writeFileSync(file, JSON.stringify({ hooks: { Stop: ownStop } }))
  assert.notEqual(cli('run', 'claude', '--merge-settings', file).status, 0)
  writeFileSync(file, JSON.stringify({ hooks: {}, disableAllHooks: true, secret: 'hidden' }))
  const refused = cli('run', 'claude', '--merge-settings', file)
  assert.match(refused.stderr, /only "hooks" can be merged, not "disableAllHooks"\.\n$/)
  assert.doesNotMatch(refused.stderr, /hidden/)
})

test('a handoff to another account keeps the merged hooks', posix, async (t) => {
  // It stops at a limit on the first account, and reports the settings it got on the other.
  const { env, project, home } = machine(
    t,
    `if (process.env.CLAUDE_CONFIG_DIR) { ${SETTINGS_REPORT} } else {
      const { spawnSync } = require('node:child_process'), fs = require('node:fs')
      const file = process.env.HOME + '/.claude/projects/slug/abc.jsonl'
      fs.mkdirSync(process.env.HOME + '/.claude/projects/slug', { recursive: true })
      fs.writeFileSync(file, 'history')
      const stopped = JSON.stringify({ hook_event_name: 'StopFailure' })
      spawnSync(process.execPath, [${JSON.stringify(CLI)}, 'hook'], {
        input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'abc', transcript_path: file }),
        env: { ...process.env, MTHOP_COPIED_CONVERSATION: 'abc' },
      })
      spawnSync(process.execPath, [${JSON.stringify(CLI)}, 'hook'], { input: stopped })
    }`,
  )
  const file = join(home, 'hooks.json')
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [ADDED] } }))
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' })
  assert.equal(cli('handoff', 'claude', 'work').status, 0)

  // The offer needs a terminal: this says there is one, and answers with its first row.
  const terminal = `data:text/javascript,${encodeURIComponent(`
    import { PassThrough } from 'node:stream'
    const input = new PassThrough()
    Object.assign(input, { isTTY: true, setRawMode() {} })
    Object.defineProperty(process, 'stdin', { value: input })
    process.stdout.isTTY = true
    setInterval(() => input.write('\\r'), 200).unref()
  `)}`
  const child = spawn(
    process.execPath,
    ['--import', terminal, CLI, 'run', 'claude', '-p', project, '--merge-settings', file],
    { env },
  )
  t.after(() => child.kill())
  const output = text(child.stdout)
  await once(child, 'exit')
  assert.match(
    await output,
    /"PreToolUse":\[\{"hooks":\[\{"type":"command","command":"true"\}\]\}\]/,
  )
})

test('an inbox whose output is closed leaves the messages unread', async (t) => {
  const stand = machine(t, '')
  const { env, cli } = stand
  closedSession(stand, { name: 'a', pid: process.pid })
  spawnSync(process.execPath, [CLI, 'send', '@user', 'keep me'], {
    env: { ...env, MTHOP_SESSION: 'a' },
  })
  const child = spawn(process.execPath, [CLI, 'user', 'inbox'], { env })
  child.stdout.destroy()
  const errors = text(child.stderr)
  await once(child, 'exit')
  assert.doesNotMatch(await errors, /\n\s+at /)
  assert.match(cli('user', 'inbox').stdout, /keep me/)
})

/** Puts a closed session on the bus without starting its tool, which Windows could not do here. */
function closedSession(
  { project, home }: ReturnType<typeof machine>,
  fields: Partial<Session>,
): void {
  const bus = new Bus(DataFolder.resolve(join(home, 'bus')))
  bus.register(session({ cwd: project, pid: 0, ...fields }))
  bus.close()
}

/** A closed agy session "api" with a saved conversation. */
function agySession(stand: ReturnType<typeof machine>): void {
  const brain = join(stand.home, 'brain')
  stand.env['MTHOP_AGY_BRAIN'] = brain
  agyConversation(brain, 'id', [asked(0, 'the request')])
  closedSession(stand, { name: 'api', account: 'agy', conversation: 'id' })
}

test('usage --json has an entry for an account that could not be read', posix, (t) => {
  // This stand-in answers as Claude Code, and fails as agy.
  const { cli } = machine(
    t,
    `if (process.argv[2] === 'usage') { console.log('raw tool output'); process.exit(1) }
    console.log('Current session: 5% used')`,
  )
  const { status, stdout, stderr } = cli('usage', '--json')
  assert.equal(status, 0, stderr)
  const read = { tool: 'claude', group: '', window: '5h', percent_left: 95 }
  const rest = { resets: '', resets_at: null, read_at: 0 }
  assert.deepEqual(JSON.parse(stdout.replace(/"read_at":\d+/g, '"read_at":0')), [
    { account: 'claude', ...read, ...rest, error: null },
    { account: 'claude-work', ...read, ...rest, error: null },
    {
      account: 'agy',
      tool: 'agy',
      group: '',
      window: null,
      percent_left: null,
      ...rest,
      error: 'the tool did not report its usage',
    },
  ])

  const none = machine(t, 'process.exit(1)').cli('usage', '--json')
  assert.equal(none.status, 1, none.stderr)
  assert.match(none.stdout, /^\[\{"account":"claude",.*\}\]\n$/)
})

test('peers --json says what can be reopened, and nothing private', (t) => {
  const stand = machine(t, '')
  const { cli, project, home } = stand
  const saved = { conversation: 'private-id', transcript: '/private/file' }
  closedSession(stand, { name: 'api', agent: 'lead', ...saved })
  closedSession(stand, { name: 'gone', account: 'claude-gone', ...saved })
  closedSession(stand, { name: 'new' })
  closedSession(stand, { name: 'open', pid: process.pid, ...saved })
  const bus = new Bus(DataFolder.resolve(join(home, 'bus')))
  bus.recordLimit('api', 'private limit text')
  bus.close()
  const db = new DatabaseSync(join(home, 'bus', 'bus.db'))
  db.exec("UPDATE sessions SET used_at = 0 WHERE name = 'new'")
  db.close()

  const { status, stdout, stderr } = cli('peers', '--json')
  assert.equal(status, 0, stderr)
  const closed = { status: 'offline', account: 'claude', cwd: project, agent: null, pid: null }
  const idle = { used_at: 1, limited: false, resumable: false }
  assert.deepEqual(JSON.parse(stdout.replace(/"used_at":\d+/g, '"used_at":1')), [
    { name: 'api', ...closed, ...idle, agent: 'lead', limited: true, resumable: true },
    { name: 'gone', ...closed, ...idle, account: 'claude-gone' },
    { name: 'new', ...closed, ...idle, used_at: null },
    { name: 'open', ...closed, ...idle, status: 'online', pid: process.pid },
  ])

  writeFileSync(join(home, 'bus', 'config.json'), '{')
  const unread = cli('peers', '--json')
  assert.equal(unread.status, 0, unread.stderr)
  assert.equal(unread.stdout.match(/"resumable":null/g)?.length, 4)
  assert.match(unread.stderr, /mthop: the accounts could not be read.*config\.json is not valid/)
  assert.doesNotMatch(unread.stderr, /\n\s+at /)
})

test('peers --json does not offer to reopen what resume cannot start', (t) => {
  const stand = machine(t, '')
  const { cli, env, home } = stand
  const saved = { account: 'claude-work', conversation: 'abc' }
  closedSession(stand, { name: 'api', ...saved })
  const resumable = () => {
    const { status, stdout, stderr } = cli('peers', '--json')
    assert.equal(status, 0, stderr)
    return stdout.match(/"resumable":\w+/g)
  }

  // Windows has no modes, and root enters any folder.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = join(home, 'locked')
    mkdirSync(locked, { mode: 0o000 })
    closedSession(stand, { name: 'locked', ...saved, cwd: locked })
    try {
      assert.deepEqual(resumable(), ['"resumable":true', '"resumable":false'])
    } finally {
      chmodSync(locked, 0o700)
    }
  }

  env['PATH'] = join(home, 'bin')
  for (const file of ['claude', 'claude.exe']) rmSync(join(home, 'bin', file), { force: true })
  assert.equal(resumable()?.includes('"resumable":true'), false)
})

test('resume --session takes a name, and never what looks like an option', posix, (t) => {
  const stand = machine(t, REPORT)
  const { cli } = stand
  closedSession(stand, { name: 'api', conversation: 'abc' })
  for (const args of [['--session=--dangerous'], ['--session', '--dangerous']]) {
    const refused = cli('resume', ...args)
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /^mthop: .*(Invalid session name|--session)/)
    assert.equal(refused.stdout, '')
  }
  const resumed = cli('resume', '--session', 'api', 'web')
  assert.equal(resumed.status, 7, resumed.stderr)
  assert.match(resumed.stdout, /"--resume","abc".*"--","web"\]/)

  const literal = cli('resume', '--session=api', '--prompt=--dangerous')
  assert.equal(literal.status, 7, literal.stderr)
  assert.match(literal.stdout, /"--","--dangerous"\]/)
  assert.doesNotMatch(literal.stdout, /dangerously/)
  const both = cli('resume', '--session=api', '--prompt=text', 'web')
  assert.equal(both.status, 1)
  assert.match(both.stderr, /not both/)
  assert.equal(both.stdout, '')
})

test('a move from agy needs a terminal, and says what to type in one', (t) => {
  const stand = machine(t, '')
  const { cli } = stand
  agySession(stand)
  const { status, stderr } = cli('resume', 'api', '--on', 'work')
  assert.equal(status, 1)
  assert.match(stderr, /to Anthropic.*in a terminal: mthop resume api --on claude-work\n$/)
  assert.match(cli('peers').stdout, /api +offline +agy/)
})

test('the error without a terminal repeats no prompt or argument, in both directions', (t) => {
  const stand = machine(t, '')
  const { cli } = stand
  closedSession(stand, { name: 'api', account: 'agy', conversation: 'id' })
  closedSession(stand, { name: 'web', account: 'claude', conversation: 'id' })
  for (const [name, on, account] of [
    ['api', 'work', 'claude-work'],
    ['web', 'agy', 'agy'],
  ] as const) {
    const args = ['secret-prompt', '--on', on, '--dangerous', '--', '--key', 'secret-value']
    const { status, stderr } = cli('resume', name, ...args)
    assert.equal(status, 1)
    const command = `with the same prompt and options added again: mthop resume ${name} --on ${account}\n`
    assert.ok(stderr.endsWith(command), stderr)
    assert.doesNotMatch(stderr, /secret|--key|--dangerous/)
  }
})

/** Lets the CLI take its pipes for a terminal, so that keys can be sent to its question. */
const TERMINAL = `data:text/javascript,${encodeURIComponent(
  'process.stdin.isTTY = process.stdout.isTTY = true; process.stdin.setRawMode = () => {}',
)}`

/** The row that was highlighted each time the question was drawn. */
function highlighted(output: string): (string | undefined)[] {
  return output
    .split('\u001b[1m> ')
    .slice(1)
    .map((part) => part.split('\u001b[0m')[0])
}

/** A machine with a closed agy session, asked in a terminal to move it to Claude. */
function movingFromAgy(t: TestContext) {
  const stand = machine(
    t,
    `if (!/Read the file \\S+/.test(process.argv.at(-1))) process.exit(1)
    const { DatabaseSync } = require('node:sqlite')
    new DatabaseSync(require('node:path').join(process.env.MTHOP_HOME, 'bus.db'))
      .exec("UPDATE sessions SET conversation = 'new-id'")
    console.log('started with a brief')`,
  )
  agySession(stand)
  const answer = (input: string) =>
    spawnSync(process.execPath, ['--import', TERMINAL, CLI, 'resume', 'api', '--on', 'work'], {
      env: stand.env,
      input,
      encoding: 'utf8',
    })
  return { ...stand, answer }
}

test('a move starts nothing on Enter', (t) => {
  const { cli, home, answer } = movingFromAgy(t)
  const refused = answer('\r')
  assert.equal(refused.status, 130, refused.stderr)
  assert.deepEqual(highlighted(refused.stdout), ['Cancel'])
  assert.doesNotMatch(refused.stdout, /started with a brief/)
  assert.equal(existsSync(join(home, 'bus', 'briefs')), false)
  assert.match(cli('peers').stdout, /api +offline +agy/)
})

test('a move starts on the explicit yes', posix, (t) => {
  const { cli, answer } = movingFromAgy(t)
  const accepted = answer('\u001b[B\r')
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.deepEqual(highlighted(accepted.stdout), ['Cancel', 'Start claude-work with the brief'])
  assert.match(accepted.stdout, /started with a brief/)
  assert.match(cli('peers').stdout, /api +offline +claude-work/)
})

test('a relative MTHOP_HOME is one folder for the brief and for the started tool', posix, (t) => {
  // This stand-in, which runs in the project folder, says where it was sent.
  const stand = machine(
    t,
    `const file = /Read the file (\\S+)/.exec(process.argv.at(-1))[1]
    console.log(JSON.stringify({ folder: process.env.MTHOP_HOME, file, found: require('node:fs').existsSync(file) }))`,
  )
  const { env, home } = stand
  agySession(stand)
  env['MTHOP_HOME'] = 'bus'
  const args = ['--import', TERMINAL, CLI, 'resume', 'api', '--on', 'work']
  const input = '\u001b[B\r'
  const { stdout, stderr } = spawnSync(process.execPath, args, {
    env,
    cwd: home,
    input,
    encoding: 'utf8',
  })
  const folder = join(realpathSync(home), 'bus')
  const report = /\{"folder".*$/m.exec(stdout)?.[0]
  assert.ok(report, stderr)
  const parsed: unknown = JSON.parse(report)
  assert.ok(typeof parsed === 'object' && parsed !== null && 'file' in parsed)
  assert.ok(typeof parsed.file === 'string' && parsed.file.startsWith(join(folder, 'briefs')))
  assert.deepEqual(parsed, { folder, file: parsed.file, found: true })
})

test(
  'on Windows, a tool that is only a script does not hide the others',
  { skip: process.platform !== 'win32' && 'script endings exist only on Windows' },
  (t) => {
    const { env, cli, home } = machine(t, '')
    const bin = join(home, 'bin')
    rmSync(join(bin, 'claude.exe'))
    writeFileSync(join(bin, 'claude.cmd'), '')
    // Has to start, unlike the empty stand-in: node answers agy's commands with an error.
    copyFileSync(process.execPath, join(bin, 'agy.exe'))
    env['PATH'] = bin

    const listed = cli('accounts')
    assert.equal(listed.status, 0, listed.stderr)
    assert.match(listed.stdout, /^claude-work +claude +unknown: needs claude\.exe/m)
    assert.match(listed.stdout, /^agy +agy +/m)
    const usage = cli('usage')
    assert.equal(usage.status, 0, usage.stderr)
    assert.match(usage.stdout, /^claude-work +/m)
    assert.match(usage.stdout, /^agy +/m)
    assert.match(usage.stderr, /claude is only a script/)
  },
)

/** Stands in for the tools' sign-in: `auth login` signs in unless the test forbids it. */
const SIGN_IN = `const fs = require('node:fs'), args = process.argv.slice(2).join(' ')
  const mark = (process.env.CLAUDE_CONFIG_DIR ?? process.env.HOME) + '/signed-in'
  if (args === 'auth login' && !process.env.REFUSE) fs.writeFileSync(mark, '')
  process.exit(args === 'auth status' && !fs.existsSync(mark) ? 1 : 0)`

test('add creates a profile, signs in, and the account is ready to use', posix, (t) => {
  const { cli, home } = machine(t, SIGN_IN)
  assert.match(cli('accounts').stdout, /claude-work +claude +no: mthop login claude-work/)

  const added = cli('add', 'home')
  assert.equal(added.status, 0, added.stderr)
  assert.match(added.stdout, /Start a session: mthop run claude-home/)
  assert.match(added.stdout, /It starts empty/)
  assert.equal(statSync(join(home, '.claude-home')).mode & 0o777, 0o700)
  assert.match(cli('accounts').stdout, /claude-home +claude +yes/)

  const again = cli('add', 'home')
  assert.equal(again.status, 0)
  assert.doesNotMatch(again.stdout, /Signing in|starts empty/)
})

test('add keeps an account whose sign-in was cancelled, so login can finish it', posix, (t) => {
  const { cli, env } = machine(t, SIGN_IN)
  const cancelled = spawnSync(process.execPath, [CLI, 'add', 'home'], {
    env: { ...env, REFUSE: '1' },
    encoding: 'utf8',
  })
  assert.equal(cancelled.status, 1)
  assert.match(cancelled.stdout, /Try again: mthop login claude-home/)
  assert.equal(cli('login', 'home').status, 0)
})

test('add refuses names and directories that would clash', posix, (t) => {
  const { cli, home, project } = machine(t, SIGN_IN)
  writeFileSync(join(project, 'notes.txt'), '')
  assert.match(cli('add', 'claude').stderr, /mthop login claude/)
  assert.match(cli('add', '../x').stderr, /An account name takes/)
  assert.match(cli('add', 'home', '--dir', project).stderr, /belongs to something else/)
  cli('add', 'home')
  assert.match(cli('add', 'home', '--dir', join(home, 'other')).stderr, /already uses/)
  writeFileSync(join(home, 'bus', 'config.json'), '{')
  assert.match(cli('accounts').stderr, /config\.json is not valid/)
})

test('a session that may still be refused does not take messages', posix, (t) => {
  const { env, cli, project } = machine(t, '')
  cli('run', 'claude', '-p', project, '-n', 'api')
  cli('send', 'api', 'keep me')
  const hook = (event: string, conversation: string) =>
    spawnSync(process.execPath, [CLI, 'hook'], {
      env: { ...env, MTHOP_SESSION: 'api', MTHOP_COPIED_CONVERSATION: 'old' },
      input: JSON.stringify({ hook_event_name: event, session_id: conversation }),
    }).status
  assert.equal(hook('SessionStart', 'old'), 0)
  assert.match(cli('log').stdout, /pending/)
})

test('a saved conversation is never replaced by accident', posix, (t) => {
  const { env, cli, project } = machine(t, '')
  const save = (session: string) =>
    spawnSync(process.execPath, [CLI, 'hook'], {
      env: { ...env, MTHOP_SESSION: session, MTHOP_COPIED_CONVERSATION: 'c' },
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'c' }),
    })
  cli('run', 'claude', '-p', project, '-n', 'api')
  save('api')
  assert.match(cli('run', 'claude', '-p', project, '-n', 'api').stderr, /mthop resume api/)
  assert.equal(cli('run', 'claude', '-p', project, '-n', 'api', '--new').status, 0)

  cli('run', 'claude', '-p', project)
  save('project-claude')
  cli('run', 'claude', '-p', project)
  assert.match(cli('peers').stdout, /project-claude-2/)
})

test('resume without a name offers only the closed sessions of this folder', posix, (t) => {
  const { env, cli, project, home } = machine(t, '')
  for (const [name, directory] of [
    ['here', project],
    ['elsewhere', home],
  ] as const) {
    cli('run', 'claude', '-p', directory, '-n', name)
    spawnSync(process.execPath, [CLI, 'hook'], {
      env: { ...env, MTHOP_SESSION: name, MTHOP_COPIED_CONVERSATION: 'c' },
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'c' }),
    })
  }
  const resume = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, [CLI, 'resume', ...args], { env, cwd, encoding: 'utf8' }).stderr
  assert.match(resume(project), /mthop resume <here>/)
  assert.match(resume(project, '--all'), /<elsewhere\|here>/)
  assert.match(resume(join(home, 'bin')), /No sessions to reopen.*--all/)
})

async function waitForHook(env: NodeJS.ProcessEnv, cli: ReturnType<typeof machine>['cli']) {
  await until(() => cli('peers').stdout.includes('api'))
  const hook = spawn(process.execPath, [CLI, 'hook'], { env: { ...env, MTHOP_SESSION: 'api' } })
  hook.stdin.end(JSON.stringify({ session_id: 'abc', transcript_path: '/tmp/abc.jsonl' }))
  await until(() => cli('peers').stdout.includes('listening'))
  return hook
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'timed out')
    await sleep(50)
  }
}

test('/rename in Claude Code renames the session on the bus', posix, (t) => {
  // This stand-in submits a prompt with each title in turn, then lists the sessions as seen inside.
  const { cli, project } = machine(
    t,
    `const { spawnSync } = require('node:child_process')
    const cli = (args, input) => spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...args], { input, encoding: 'utf8' })
    if (process.argv.includes('taken')) process.exit()
    for (const session_title of ['api', 'Minha API', 'taken'])
      console.log(cli(['hook'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_title })).stdout.trim() || 'nothing')
    console.log(cli(['peers']).stdout)
    console.log(cli(['send', 'Minha-API', 'x']).stderr)`,
  )
  cli('run', 'claude', '-p', project, '-n', 'taken')
  const bus = new DatabaseSync(join(project, '..', 'bus', 'bus.db'))
  bus.exec("UPDATE sessions SET conversation = 'c'")
  bus.close()

  const { stdout, stderr } = cli('run', 'claude', '-p', project, '-n', 'api')
  assert.equal(stderr, '')
  const [same, renamed, refused] = stdout.split('\n')
  assert.equal(same, 'nothing')
  assert.match(renamed ?? '', /Your name on mthop is now .*Minha-API/)
  assert.match(refused ?? '', /already a session named .*"sessionTitle":"Minha-API"/)
  assert.match(stdout, /Minha-API \(you\) +online/)
  assert.match(stdout, /cannot message itself/)
  assert.match(cli('peers').stdout, /^Minha-API +offline/m)
})

test('rename works on closed sessions, and on open ones only for agy', posix, async (t) => {
  const { cli, env, project } = machine(t, 'setTimeout(() => {}, 60_000)')
  for (const [account, name] of [
    ['claude', 'one'],
    ['agy', 'two'],
  ] as const) {
    const session = spawn(process.execPath, [CLI, 'run', account, '-p', project, '-n', name], {
      env,
    })
    t.after(() => session.kill())
    while (!cli('peers').stdout.includes(name)) await sleep(50)
  }
  assert.match(cli('rename', 'one', 'uno').stderr, /type \/rename uno there/)
  assert.equal(cli('rename', 'two', 'dos').status, 0)
  assert.match(cli('peers').stdout, /^dos +online/m)
  assert.match(cli('rename', 'nobody', 'x').stderr, /No session named/)
})

test('an agent cannot start sessions, switch accounts or sign in', (t) => {
  const { env, project } = machine(t, REPORT)
  const inside = { ...env, MTHOP_SESSION: 'api' }
  for (const args of [
    ['run', 'claude', '-p', project, '--dangerous', 'do anything'],
    ['resume', 'api', '--dangerous'],
    ['add', 'other'],
    ['login', 'claude'],
    ['handoff', 'work', 'claude'],
    ['rename', 'api', 'web'],
    ['forget', 'api'],
  ]) {
    const result = spawnSync(process.execPath, [CLI, ...args], { env: inside, encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /is for the user/)
    assert.equal(result.stdout, '')
  }
})

test('forget --older removes only old closed sessions, and not without a yes', posix, (t) => {
  const { cli, env, project } = machine(t, '')
  for (const name of ['old', 'recent']) cli('run', 'claude', '-p', project, '-n', name)
  const db = new DatabaseSync(join(env['MTHOP_HOME'] ?? '', 'bus.db'))
  const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60_000
  db.prepare("UPDATE sessions SET used_at = ? WHERE name = 'old'").run(twoDaysAgo)
  db.close()

  const unasked = cli('forget', '--older', '1')
  assert.equal(unasked.status, 1)
  assert.match(unasked.stderr, /add --yes/)
  assert.match(cli('peers').stdout, /old +offline/)
  assert.match(cli('forget', '--older', '1', '--yes').stdout, /Forgot old\..*\n.*not touched/)
  assert.doesNotMatch(cli('peers').stdout, /^old /m)
  assert.match(cli('peers').stdout, /recent +offline/)
})

test('forget --unused-since removes none when one was used at or after that time', (t) => {
  const stand = machine(t, '')
  const { cli, home } = stand
  for (const name of ['idle', 'resumed']) closedSession(stand, { name })
  const db = new DatabaseSync(join(home, 'bus', 'bus.db'))
  db.exec("UPDATE sessions SET used_at = iif(name = 'idle', 1000, 2000)")
  db.close()

  const refused = cli('forget', '--unused-since', '2000', '--', 'idle', 'resumed')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /"resumed" was used since/)
  assert.match(cli('peers').stdout, /^idle +offline/m)
  const future = String((Date.now() + 60_000) * 1000)
  assert.match(cli('forget', '--unused-since', future, '--', 'idle').stderr, /not in the future/)
  assert.match(cli('peers').stdout, /^idle +offline/m)
  const removed = cli('forget', '--unused-since', '2001', '--', 'idle', 'resumed')
  assert.match(removed.stdout, /Forgot idle\.\nForgot resumed\./)
})

test('never starts a tool that the project brings along', posix, (t) => {
  const { env, cli, project } = machine(t, REPORT)
  writeFileSync(join(project, 'claude'), `#!${process.execPath}\nconsole.log('hijacked')`)
  chmodSync(join(project, 'claude'), 0o755)
  env['PATH'] = ['.', '', env['PATH']].join(delimiter)
  const result = cli('run', 'claude', '-p', project)
  assert.equal(result.status, 7, result.stderr)
  assert.doesNotMatch(result.stdout, /hijacked/)
})

test('warns when one credential would be used for every account', posix, (t) => {
  const { env, cli, project } = machine(t, REPORT)
  env['ANTHROPIC_API_KEY'] = 'secret-value'
  const { stderr } = cli('run', 'work', '-p', project)
  assert.match(stderr, /ANTHROPIC_API_KEY is set/)
  assert.doesNotMatch(stderr, /secret-value/)
})

test('handoff is off until the user names the accounts, and add keeps it', posix, (t) => {
  const { cli, home } = machine(t, SIGN_IN)
  assert.match(cli('handoff').stdout, /^Off/)
  assert.match(cli('handoff', 'work', 'claude').stdout, /will offer: claude\./)
  assert.match(cli('handoff', 'work', 'agy').stderr, /between Claude accounts only/)
  assert.match(cli('handoff', 'work', 'work').stderr, /different account/)
  assert.match(cli('handoff', 'work').stderr, /Usage/)
  cli('add', 'home')
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'bus', 'config.json'), 'utf8')), {
    accounts: { 'claude-home': join(home, '.claude-home') },
    handoff: { 'claude-work': ['claude'] },
  })
  assert.match(cli('handoff', 'work', '--off').stdout, /no longer/)
  assert.match(cli('handoff').stdout, /^Off/)
})

test('a session closed at a limit says so, and moves nothing without a terminal', posix, (t) => {
  const { cli, project, home } = machine(
    t,
    `const { spawnSync } = require('node:child_process')
    for (const input of [
      { hook_event_name: 'SessionStart', session_id: 'abc' },
      { hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: 'Resets 3pm' },
    ]) spawnSync(process.execPath, [${JSON.stringify(CLI)}, 'hook'], {
      input: JSON.stringify(input), env: { ...process.env, MTHOP_COPIED_CONVERSATION: 'abc' },
    })`,
  )
  cli('handoff', 'claude', 'work')
  const { stderr } = cli('run', 'claude', '-p', project, '-n', 'api')
  assert.match(stderr, /"api" stopped at a limit of claude: Resets 3pm\nTo reopen it later/)
  assert.match(cli('peers').stdout, /api +offline +claude /)
  assert.equal(existsSync(join(home, '.claude-work', 'projects')), false)
})

test(
  'all reaches every other open session, and one that is full does not stop it',
  posix,
  async (t) => {
    const { env, cli, project } = machine(t, 'setTimeout(() => {}, 30_000)')
    const cliAs = (session: string, ...args: string[]) =>
      spawnSync(process.execPath, [CLI, ...args], {
        env: { ...env, MTHOP_SESSION: session },
        encoding: 'utf8',
      })
    assert.match(cli('send', 'all', 'hi').stderr, /No other session is open/)
    assert.match(cli('run', 'claude', '-p', project, '-n', 'all').stderr, /reserved/)
    for (const name of ['a', 'b', 'c']) {
      const child = spawn(process.execPath, [CLI, 'run', 'claude', '-p', project, '-n', name], {
        env,
      })
      t.after(() => child.kill())
      await until(() => cli('peers').stdout.includes(`${name} `))
    }
    assert.equal(cliAs('a', 'send', 'all', 'hi').stdout, 'Sent #1 to b.\nSent #2 to c.\n')
    assert.equal(cliAs('a', 'ask', 'all', 'status?').stdout, 'Sent #3 to b.\nSent #4 to c.\n')

    const db = new DatabaseSync(join(env['MTHOP_HOME'] ?? '', 'bus.db'))
    const fill = db.prepare(
      "INSERT INTO messages (sender, recipient, body, sent_at) VALUES ('x', 'b', 'x', 0)",
    )
    for (let count = 0; count < MAX_PENDING; count++) fill.run()
    db.close()
    const partial = cliAs('a', 'send', 'all', 'again')
    assert.equal(partial.status, 1)
    assert.match(partial.stderr, /not sent to b: .*waiting/)
    assert.match(partial.stdout, /^Sent #\d+ to c\.\n$/)
  },
)

test(
  'an agy session resolves via ANTIGRAVITY_CONVERSATION_ID without MTHOP_SESSION',
  posix,
  async (t) => {
    const { env, cli, project, home } = machine(t, 'setTimeout(() => {}, 30_000)')
    const projectPath = realpathSync(project)
    const peerPath = join(home, 'peer-project')
    mkdirSync(peerPath)
    const child = spawn(process.execPath, [CLI, 'run', 'agy', '-p', projectPath, '-n', 'game'], {
      env,
    })
    const peer = spawn(process.execPath, [CLI, 'run', 'claude', '-p', peerPath, '-n', 'peer'], {
      env,
    })
    t.after(() => {
      child.kill()
      peer.kill()
    })
    await until(
      () => cli('peers').stdout.includes('game ') && cli('peers').stdout.includes('peer '),
    )

    const cliAgy = (convId: string, cwd: string, ...args: string[]) =>
      spawnSync(process.execPath, [CLI, ...args], {
        env: { ...env, ANTIGRAVITY_CONVERSATION_ID: convId },
        cwd,
        encoding: 'utf8',
      })

    // Unbound running session in the same cwd resolves and binds on ask.
    assert.match(cliAgy('conv-agy-1', projectPath, 'peers').stdout, /game \(you\)/)
    const asked = cliAgy('conv-agy-1', projectPath, 'ask', 'peer', 'hello?')
    assert.equal(asked.status, 0, asked.stderr)
    assert.match(asked.stdout, /^Sent #(\d+) to peer\.$/m)
    const questionId = Number(/^Sent #(\d+)/m.exec(asked.stdout)?.[1])

    // Bound session resolves by conversation id even from a different cwd.
    const otherCwd = join(projectPath, '..')
    assert.match(cliAgy('conv-agy-1', otherCwd, 'peers').stdout, /game \(you\)/)
    assert.equal(cliAgy('conv-agy-1', otherCwd, 'send', 'peer', 'update').status, 0)
    const peerReply = spawnSync(process.execPath, [CLI, 'reply', String(questionId), 'hi back'], {
      env: { ...env, MTHOP_SESSION: 'peer' },
      encoding: 'utf8',
    })
    assert.equal(peerReply.status, 0, peerReply.stderr)

    const heard = cliAgy('conv-agy-1', otherCwd, 'listen')
    assert.equal(heard.status, 0, heard.stderr)
    assert.match(heard.stdout, /hi back/)
    const replyId = Number(/message #(\d+)/.exec(heard.stdout)?.[1])
    assert.equal(cliAgy('conv-agy-1', otherCwd, 'reply', String(replyId), 'thanks').status, 0)

    // Unknown conversation from another cwd has no match and refuses agent-only commands.
    const missing = cliAgy('conv-unknown', otherCwd, 'listen')
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /only works inside a session/)

    // Also blocks user-only commands inside agy sessions.
    for (const args of [
      ['run', 'claude', '-p', projectPath],
      ['resume', 'game'],
    ]) {
      const blocked = cliAgy('conv-agy-1', otherCwd, ...args)
      assert.equal(blocked.status, 1)
      assert.match(blocked.stderr, /is for the user/)
    }
  },
)

test(
  'ensureAgyShim manages an executable shim without touching unmanaged files or missing dirs',
  { skip: process.platform === 'win32' && 'agy.test.ts covers the Windows shim' },
  (t) => {
    const dir = temporaryDirectory(t)
    const missing = join(dir, 'does-not-exist')
    ensureAgyShim({ binDir: missing, nodePath: '/n', cliPath: '/c' })
    assert.equal(existsSync(missing), false)

    const binDir = join(dir, 'bin')
    mkdirSync(binDir)
    const target = join(binDir, 'mthop')
    ensureAgyShim({ binDir, nodePath: "/opt/node's/bin", cliPath: '/app/dist/cli.js' })
    const content = readFileSync(target, 'utf8')
    assert.equal(
      content,
      "#!/bin/sh\n# Managed by mthop so agy sessions can run mthop with a minimal PATH.\nexec '/opt/node'\\''s/bin' '/app/dist/cli.js' \"$@\"\n",
    )
    assert.equal(statSync(target).mode & 0o777, 0o755)

    // Idempotent update when already matching.
    const before = statSync(target).mtimeMs
    ensureAgyShim({ binDir, nodePath: "/opt/node's/bin", cliPath: '/app/dist/cli.js' })
    assert.equal(statSync(target).mtimeMs, before)

    // Managed shim gets updated when paths change.
    ensureAgyShim({ binDir, nodePath: '/new/node', cliPath: '/new/cli.js' })
    assert.match(readFileSync(target, 'utf8'), /exec '\/new\/node' '\/new\/cli\.js' "\$@"/)

    // Unmanaged file is left untouched.
    writeFileSync(target, '#!/bin/sh\necho custom\n', { mode: 0o755 })
    ensureAgyShim({ binDir, nodePath: '/other/node', cliPath: '/other/cli.js' })
    assert.equal(readFileSync(target, 'utf8'), '#!/bin/sh\necho custom\n')
  },
)
