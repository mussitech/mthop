import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Account } from '../src/accounts.ts'
import { MAX_BRIEF_CHARS, readAgyBrief, readBrief } from '../src/brief.ts'
import { Bus } from '../src/bus.ts'
import { closedSession, resumeFromBrief, run } from '../src/run.ts'
import { introduction } from '../src/prompts.ts'
import { agyArgs } from '../src/tools/agy.ts'
import { DataFolder } from '../src/private.ts'
import {
  agyConversation,
  asked,
  deadPid,
  madeAt,
  session,
  step,
  temporaryDirectory,
} from './helpers.ts'

/** For tests with stand-in tools, which only POSIX systems can run. */
const posix = {
  skip:
    process.platform === 'win32' &&
    'the stand-ins for the tools are shebang scripts, which Windows cannot execute',
}

function said(type: 'user' | 'assistant', content: unknown, more: object = {}): object {
  return { type, message: { content }, ...more }
}

function transcript(t: TestContext, entries: object[]): string {
  const file = join(temporaryDirectory(t), 'id.jsonl')
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n'))
  return file
}

test('a brief has the last summary and the words after it, nothing else', async (t) => {
  const brief = await readBrief(
    transcript(t, [
      said('user', 'before the summary'),
      said('user', 'kept\u2028whole', { uuid: 'k' }),
      {
        type: 'system',
        subtype: 'compact_boundary',
        compactMetadata: { preservedMessages: { uuids: ['k'] } },
      },
      said('user', 'the summary', { isCompactSummary: true }),
      said('user', '<command-name>/go</command-name><command-args>now</command-args>'),
      said('user', 'the request<system-reminder>hidden</system-reminder>'),
      said('assistant', [{ type: 'thinking', thinking: 'hidden' }]),
      said('assistant', [{ type: 'tool_use', input: { command: 'hidden' } }]),
      said('user', [{ type: 'tool_result', content: 'hidden' }]),
      said('assistant', [{ type: 'text', text: 'the answer\n### User' }]),
      said('assistant', 'hidden', { isSidechain: true }),
      said('user', 'hidden', { isMeta: true }),
      said('user', 'hidden', { origin: { kind: 'task-notification' } }),
      said('user', '<local-command-stdout>hidden</local-command-stdout>'),
      { type: 'attachment', attachment: { type: 'queued_command', prompt: 'typed while busy' } },
    ]),
  )
  assert.equal(
    brief?.text,
    '## Summary of the earlier part\n\n> the summary\n\n## Latest messages\n\n' +
      '### User\n\n> kept\n> whole\n\n### User\n\n> /go now\n\n### User\n\n> the request\n\n### Assistant\n\n> the answer\n> ### User\n\n### User\n\n> typed while busy',
  )
})

test('a brief that is too long keeps the newest messages', async (t) => {
  const long = 'x'.repeat(MAX_BRIEF_CHARS * 0.6)
  const brief = await readBrief(
    transcript(t, [said('user', `oldest ${long}`), said('user', long), said('user', 'newest')]),
  )
  assert.ok(brief)
  assert.equal(brief.messages, 2)
  assert.doesNotMatch(brief.text, /oldest/)
  assert.match(brief.text, /newest$/)

  const summary = said('user', long + long, { isCompactSummary: true })
  const after = await readBrief(transcript(t, [summary, said('user', `${long} latest`)]))
  assert.match(after?.text ?? '', /latest$/)
  assert.ok((after?.text.length ?? 0) < MAX_BRIEF_CHARS + 100)
})

/** The first message of an mthop session, as agy saves it. */
function introduced(prompt: string | undefined): string {
  const options = { name: 'api', agent: undefined, dangerous: false, conversation: undefined }
  return agyArgs({ ...options, prompt, extraArgs: [] }).at(-1) ?? ''
}

test('an agy brief has the last summary and the words after it, without what was undone', async (t) => {
  const brief = await readAgyBrief(
    agyConversation(temporaryDirectory(t), 'id', [
      asked(0, 'before the summary'),
      step(1, 'CHECKPOINT', 'the summary'),
      asked(2, introduced(undefined)),
      asked(3, introduced('the task')),
      step(4, 'PLANNER_RESPONSE', undefined, { thinking: 'hidden', tool_calls: [{}] }),
      step(5, 'GENERIC', 'hidden'),
      step(6, 'SYSTEM_MESSAGE', 'hidden'),
      step(7, 'PLANNER_RESPONSE', 'the answer', { thinking: 'hidden' }),
      asked(8, 'undone'),
      step(9, 'CHECKPOINT', 'undone summary'),
      step(10, 'PLANNER_RESPONSE', 'undone answer'),
      // A rewind numbers the steps again from where it went back to.
      asked(8, 'instead'),
      // Written late, which is no rewind.
      step(10, 'PLANNER_RESPONSE', 'second', madeAt(2000)),
      step(9, 'PLANNER_RESPONSE', 'first', madeAt(1999)),
      // Rewound again, with the later step written first.
      asked(11, 'undone too'),
      step(12, 'PLANNER_RESPONSE', 'undone as well'),
      step(12, 'PLANNER_RESPONSE', 'fourth', madeAt(3001)),
      step(11, 'PLANNER_RESPONSE', 'third', madeAt(3000)),
    ]),
  )
  assert.equal(
    brief?.text,
    '## Summary of the earlier part\n\n> the summary\n\n## Latest messages\n\n' +
      '### User\n\n> the task\n\n### Assistant\n\n> the answer\n\n### User\n\n> instead\n\n### Assistant\n\n> second\n\n### Assistant\n\n> first\n\n### Assistant\n\n> fourth\n\n### Assistant\n\n> third',
  )
})

test('an agy brief is refused rather than made from less than was said', async (t) => {
  const brain = temporaryDirectory(t)
  const read = (entries: object[]) => readAgyBrief(agyConversation(brain, 'id', entries))
  for (const unknown of [
    { role: 'user', text: 'another format' },
    step(1, 'USER_INPUT', 'no request tags'),
    step(1, 'PLANNER_RESPONSE', 'cut', { truncated_fields: ['content'] }),
    step(1, 'USER_MESSAGE', 'new kind', { source: 'USER_EXPLICIT' }),
    step(1, 'USER_INPUT', '<USER_REQUEST>x</USER_REQUEST>', { source: 'USER_IMPLICIT' }),
    step(1, 'PLANNER_RESPONSE', undefined),
    step(1, 'CHECKPOINT', ' \n'),
  ]) {
    await assert.rejects(read([asked(0, 'the request'), unknown]), /Line 2 .* not in a format/)
  }
  const failed = step(1, 'PLANNER_RESPONSE', 'said before failing', { status: 'ERROR' })
  assert.match((await read([asked(0, 'the request'), failed]))?.text ?? '', /said before failing$/)
  const onlyMthop = [asked(0, `${introduction('api')}\nDo not poll it or wait for it.\n\n`)]
  assert.equal(await read(onlyMthop), undefined)
})

/** What the stand-in for Claude Code noted. */
function reportOf(json: string) {
  const parsed: unknown = JSON.parse(json)
  assert.ok(typeof parsed === 'object' && parsed !== null)
  assert.ok('args' in parsed && Array.isArray(parsed.args))
  assert.ok('file' in parsed && typeof parsed.file === 'string')
  assert.ok('home' in parsed && typeof parsed.home === 'string')
  assert.ok('brief' in parsed && typeof parsed.brief === 'string')
  const { file, home, brief } = parsed
  return { args: parsed.args.map(String), file, home, brief }
}

test('a move from agy starts Claude only on yes, and says how to go back', posix, async (t) => {
  const home = temporaryDirectory(t)
  const brain = join(home, 'brain')
  const saved = agyConversation(brain, 'old-id', [asked(0, 'the request')])
  const before = readFileSync(saved, 'utf8')
  const seen = join(home, 'seen')
  // Stands in for Claude Code: notes its arguments and the brief, then reports a conversation.
  writeFileSync(
    join(home, 'claude'),
    `#!${process.execPath}
    const fs = require('node:fs'), { DatabaseSync } = require('node:sqlite')
    const args = process.argv.slice(2), file = /Read the file (\\S+)/.exec(args.at(-1))[1]
    new DatabaseSync(${JSON.stringify(join(home, 'bus', 'bus.db'))})
      .exec("UPDATE sessions SET conversation = 'new-id'")
    fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, file, home: process.env.CLAUDE_CONFIG_DIR, brief: fs.readFileSync(file, 'utf8') }))`,
  )
  chmodSync(join(home, 'claude'), 0o755)
  process.env['PATH'] = [home, process.env['PATH']].join(delimiter)
  process.env['MTHOP_AGY_BRAIN'] = brain
  const bus = new Bus(DataFolder.resolve(join(home, 'bus')))
  t.after(() => {
    bus.close()
  })
  const old = { name: 'api', account: 'agy', cwd: home, pid: 0, conversation: 'old-id' }
  bus.register(session({ ...old, agent: 'lead' }))
  const accounts: Account[] = [
    { name: 'claude-a', tool: 'claude', home: join(home, '.claude-a') },
    { name: 'agy', tool: 'agy', home: undefined },
  ]
  const options = { dangerous: false, prompt: 'go on', extraArgs: ['--model', 'x'] }
  const questions: string[] = []
  const move = (yes: boolean) =>
    resumeFromBrief(bus, 'api', accounts, 'claude-a', options, (title) => {
      questions.push(title.join('\n'))
      return Promise.resolve(yes)
    })
  const stderr = t.mock.method(process.stderr, 'write', () => true)

  const unchanged = bus.session('api')
  assert.equal(await move(false), undefined)
  assert.deepEqual(bus.session('api'), unchanged)
  assert.equal(existsSync(seen), false)
  assert.equal(existsSync(join(home, 'bus', 'briefs')), false)
  assert.match(
    questions[0] ?? '',
    /goes to: Anthropic, or an endpoint in your or the project settings\n[\s\S]*old-id\nLast from you: the request\n[\s\S]*secrets included/,
  )

  assert.equal((await move(true))?.name, 'api')
  const report = reportOf(readFileSync(seen, 'utf8'))
  assert.equal(report.home, join(home, '.claude-a'))
  assert.match(report.brief, /### User\n\n> the request/)
  const folder = dirname(report.file)
  assert.deepEqual(report.args.slice(-4, -1), ['--model', 'x', '--'])
  assert.doesNotMatch(report.args.join('\n'), /^--add-dir/m)
  assert.match(report.args.at(-1) ?? '', /Then, from your user: go on$/)
  for (const flag of ['--resume', '--agent', '--dangerously-skip-permissions']) {
    assert.equal(report.args.includes(flag), false)
  }
  assert.equal(existsSync(folder), false)
  assert.equal(bus.session('api').account, 'claude-a')
  const told = String(stderr.mock.calls.at(-1)?.arguments[0])
  assert.match(told, /run 'agy' -n api .* -a 'lead' --new -- --conversation old-id\n/)
  assert.match(told, /run 'claude-a' -n api-claude .* -- --resume new-id\n$/)
  assert.equal(readFileSync(saved, 'utf8'), before)
})

test('a move to agy changes nothing on no, and on yes says how to go back', posix, async (t) => {
  const home = temporaryDirectory(t)
  const claude = join(home, '.claude-a')
  const saved = join(claude, 'projects', 'slug', 'old-id.jsonl')
  mkdirSync(join(claude, 'projects', 'slug'), { recursive: true })
  writeFileSync(saved, JSON.stringify(said('user', 'the request')))
  const seen = join(home, 'seen')
  // Stands in for agy: notes the brief, then does what a rename and `mthop listen` would.
  writeFileSync(
    join(home, 'agy'),
    `#!${process.execPath}
    const fs = require('node:fs'), { DatabaseSync } = require('node:sqlite')
    const prompt = process.argv.at(-1)
    new DatabaseSync(${JSON.stringify(join(home, 'bus', 'bus.db'))})
      .exec("UPDATE sessions SET name = 'web', conversation = 'agy-id'")
    const file = /Read the file (\\S+)/.exec(prompt)[1]
    fs.writeFileSync(${JSON.stringify(seen)}, file + '\\n' + (fs.statSync(file).mode & 0o777) + '\\n' + fs.readFileSync(file, 'utf8'))`,
  )
  // Each test file runs in its own process, so these need no restoring.
  process.env['PATH'] = [home, process.env['PATH']].join(delimiter)
  process.env['MTHOP_AGY_BIN'] = join(home, 'none')
  const bus = new Bus(DataFolder.resolve(join(home, 'bus')))
  t.after(() => {
    bus.close()
  })
  const old = { name: 'api', account: 'claude-a', cwd: home, pid: 0, conversation: 'old-id' }
  bus.register(session({ ...old, transcript: saved }))
  const accounts: Account[] = [
    { name: 'claude-a', tool: 'claude', home: claude },
    { name: 'agy', tool: 'agy', home: undefined },
  ]
  const options = { dangerous: false, prompt: undefined, extraArgs: [] }
  const move = (yes: boolean) =>
    resumeFromBrief(bus, 'api', accounts, 'agy', options, () => Promise.resolve(yes))
  const stderr = t.mock.method(process.stderr, 'write', () => true)

  const unchanged = bus.session('api')
  assert.equal(await move(false), undefined)
  assert.deepEqual(bus.session('api'), unchanged)
  assert.equal(existsSync(join(home, 'bus', 'briefs')), false)

  // Not executable yet, so the start fails.
  await assert.rejects(move(true), /Could not start/)
  assert.deepEqual(bus.session('api'), unchanged)
  assert.deepEqual(readdirSync(join(home, 'bus', 'briefs')), [])

  chmodSync(join(home, 'agy'), 0o755)
  assert.equal((await move(true))?.name, 'web')
  const [file = '', mode, ...content] = readFileSync(seen, 'utf8').split('\n')
  assert.equal(Number(mode), 0o600)
  assert.match(content.join('\n'), /the request/)
  assert.equal(existsSync(file), false)
  assert.equal(bus.session('web').account, 'agy')
  const told = String(stderr.mock.calls.at(-1)?.arguments[0])
  assert.match(told, /-n web .*--new -- --resume old-id\n/)
  assert.match(told, /--conversation agy-id\n$/)
  assert.match(readFileSync(join(home, 'bus', 'moved.log'), 'utf8'), /--resume old-id/)
  assert.equal(readFileSync(saved, 'utf8'), JSON.stringify(said('user', 'the request')))
  assert.equal(statSync(join(home, 'bus', 'briefs')).mode & 0o777, 0o700)
})

test('a tool closing with no conversation keeps the old one', posix, async (t) => {
  const home = temporaryDirectory(t)
  const brain = join(home, 'brain')
  agyConversation(brain, 'old-id', [asked(0, 'the request')])
  // Stands in for a Claude Code that is refused at its first dialog.
  writeFileSync(join(home, 'claude'), `#!${process.execPath}\nprocess.exitCode = 1`)
  chmodSync(join(home, 'claude'), 0o755)
  // Each test file runs in its own process, so these need no restoring.
  process.env['PATH'] = [home, process.env['PATH']].join(delimiter)
  process.env['MTHOP_AGY_BRAIN'] = brain
  const bus = new Bus(DataFolder.resolve(join(home, 'bus')))
  t.after(() => {
    bus.close()
  })
  const clock = t.mock.method(Date, 'now', () => 1000)
  bus.register(session({ name: 'api', account: 'agy', cwd: home, pid: 0, conversation: 'old-id' }))
  clock.mock.restore()
  const unchanged = bus.session('api')
  const agy: Account = { name: 'agy', tool: 'agy', home: undefined }
  const claude: Account = { name: 'claude-a', tool: 'claude', home: join(home, '.claude-a') }
  const accounts = [claude, agy]
  const options = { dangerous: false, prompt: undefined, extraArgs: [] }
  const stderr = t.mock.method(process.stderr, 'write', () => true)

  const ended = await resumeFromBrief(bus, 'api', accounts, 'claude-a', options, () =>
    Promise.resolve(true),
  )
  assert.equal(ended?.exitCode, 1)
  assert.deepEqual(bus.session('api'), unchanged)
  assert.ok((bus.peers()[0]?.usedAt ?? 0) > 1000)
  const told = String(stderr.mock.calls.at(-1)?.arguments[0])
  assert.match(told, /closed before it reported a conversation, so "api" keeps the earlier one/)
  // A hook of that run that writes late names a launcher which no longer has the session.
  bus.recordConversation('api', 'late-id', null, undefined, process.pid)
  assert.deepEqual(bus.session('api'), unchanged)

  // agy may have had a conversation that it did not report, but a name with none cannot be resumed.
  writeFileSync(join(home, 'agy'), `#!${process.execPath}\n`)
  chmodSync(join(home, 'agy'), 0o755)
  process.env['MTHOP_AGY_BIN'] = join(home, 'none')
  bus.register(session({ name: 'api', cwd: home, pid: 0, conversation: 'old-id' }))
  const earlier = bus.session('api')
  await run(bus, {
    ...options,
    account: agy,
    project: home,
    name: 'api',
    agent: undefined,
    replace: true,
  })
  assert.deepEqual(closedSession(bus, 'api'), earlier)
  assert.match(
    String(stderr.mock.calls.at(-1)?.arguments[0]),
    /agy closed .* keeps the earlier one\. .* agy's own history/,
  )

  // With its hooks off Claude Code reports nothing, yet it can send, and a reply is not for the old one.
  bus.register(session({ name: 'web', cwd: home, pid: 0, conversation: 'old-id' }))
  writeFileSync(
    join(home, 'claude'),
    `#!${process.execPath}
  const { DatabaseSync } = require('node:sqlite')
  new DatabaseSync(${JSON.stringify(join(home, 'bus', 'bus.db'))})
    .exec("INSERT INTO messages (sender, recipient, body, sent_at) VALUES ('web', '@user', 'hi', 0)")`,
  )
  await run(bus, {
    ...options,
    account: claude,
    project: home,
    name: 'web',
    agent: undefined,
    replace: true,
  })
  assert.equal(bus.hasConversation('web'), false)
})

test('the cleanup of briefs removes what mthop left, not a folder of yours', posix, async (t) => {
  const home = temporaryDirectory(t)
  const brain = join(home, 'brain')
  agyConversation(brain, 'old-id', [asked(0, 'the request')])
  // Stands in for Claude Code, which only has to start and end.
  writeFileSync(join(home, 'claude'), `#!${process.execPath}\n`)
  chmodSync(join(home, 'claude'), 0o755)
  // Each test file runs in its own process, so these need no restoring.
  process.env['PATH'] = [home, process.env['PATH']].join(delimiter)
  process.env['MTHOP_AGY_BRAIN'] = brain
  const bus = new Bus(DataFolder.resolve(join(home, 'bus')))
  t.after(() => {
    bus.close()
  })
  bus.register(session({ name: 'api', account: 'agy', cwd: home, pid: 0, conversation: 'old-id' }))
  const accounts: Account[] = [
    { name: 'claude-a', tool: 'claude', home: join(home, '.claude-a') },
    { name: 'agy', tool: 'agy', home: undefined },
  ]
  const briefs = join(home, 'bus', 'briefs')
  const pid = deadPid()
  const left = join(briefs, `${pid}-a1B2c3`)
  // Fits the name mthop gives, as `2026-client` does.
  const yours = join(briefs, `${pid}-client`)
  // Only its first line tells your `brief.md` from one of mthop.
  const alone = join(briefs, `${pid}-studio`)
  mkdirSync(left, { recursive: true })
  writeFileSync(join(left, 'brief.md'), '# Brief of the agy conversation of "api"\n')
  mkdirSync(yours)
  writeFileSync(join(yours, 'notes.md'), 'yours')
  mkdirSync(alone)
  writeFileSync(join(alone, 'brief.md'), 'yours')
  t.mock.method(process.stderr, 'write', () => true)

  const options = { dangerous: false, prompt: undefined, extraArgs: [] }
  await resumeFromBrief(bus, 'api', accounts, 'claude-a', options, () => Promise.resolve(true))
  assert.deepEqual(readdirSync(briefs).sort(), [`${pid}-client`, `${pid}-studio`])
  assert.equal(readFileSync(join(alone, 'brief.md'), 'utf8'), 'yours')
  assert.equal(readFileSync(join(yours, 'notes.md'), 'utf8'), 'yours')
})

test(
  'a log that fails after the tool closed keeps its exit code and says the way back',
  posix,
  async (t) => {
    const home = temporaryDirectory(t)
    const brain = join(home, 'brain')
    agyConversation(brain, 'old-id', [asked(0, 'the request')])
    const log = join(home, 'bus', 'moved.log')
    // Stands in for Claude Code: reports a conversation, then puts a folder where the log was, which
    // no one can append to.
    writeFileSync(
      join(home, 'claude'),
      `#!${process.execPath}
    const fs = require('node:fs'), log = ${JSON.stringify(log)}
    const { DatabaseSync } = require('node:sqlite')
    new DatabaseSync(${JSON.stringify(join(home, 'bus', 'bus.db'))})
      .exec("UPDATE sessions SET conversation = 'new-id'")
    fs.rmSync(log)
    fs.mkdirSync(log)
    process.exitCode = 3`,
    )
    chmodSync(join(home, 'claude'), 0o755)
    // Each test file runs in its own process, so these need no restoring.
    process.env['PATH'] = [home, process.env['PATH']].join(delimiter)
    process.env['MTHOP_AGY_BRAIN'] = brain
    const bus = new Bus(DataFolder.resolve(join(home, 'bus')))
    t.after(() => {
      bus.close()
    })
    bus.register(
      session({ name: 'api', account: 'agy', cwd: home, pid: 0, conversation: 'old-id' }),
    )
    const accounts: Account[] = [
      { name: 'claude-a', tool: 'claude', home: join(home, '.claude-a') },
      { name: 'agy', tool: 'agy', home: undefined },
    ]
    const options = { dangerous: false, prompt: undefined, extraArgs: [] }
    const stderr = t.mock.method(process.stderr, 'write', () => true)

    const ended = await resumeFromBrief(bus, 'api', accounts, 'claude-a', options, () =>
      Promise.resolve(true),
    )
    assert.equal(ended?.exitCode, 3)
    const told = String(stderr.mock.calls.at(-1)?.arguments[0])
    assert.match(told, /--conversation old-id\n/)
    assert.match(told, /could not be logged/)
  },
)
