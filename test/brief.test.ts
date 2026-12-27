import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Account } from '../src/accounts.ts'
import { MAX_BRIEF_CHARS, readBrief } from '../src/brief.ts'
import { Bus } from '../src/bus.ts'
import { resumeFromBrief } from '../src/run.ts'
import { session, temporaryDirectory } from './helpers.ts'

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
      said('user', 'the summary', { isCompactSummary: true }),
      said('user', 'the request<system-reminder>hidden</system-reminder>'),
      said('assistant', [{ type: 'thinking', thinking: 'hidden' }]),
      said('assistant', [{ type: 'tool_use', input: { command: 'hidden' } }]),
      said('user', [{ type: 'tool_result', content: 'hidden' }]),
      said('assistant', [{ type: 'text', text: 'the answer' }]),
      said('assistant', 'hidden', { isSidechain: true }),
      said('user', 'hidden', { isMeta: true }),
      said('user', 'hidden', { origin: { kind: 'task-notification' } }),
      said('user', '<local-command-stdout>hidden</local-command-stdout>'),
      { type: 'attachment', attachment: { type: 'queued_command', prompt: 'typed while busy' } },
    ]),
  )
  assert.equal(
    brief?.text,
    '## Summary of the earlier part\n\nthe summary\n\n## Latest messages\n\n' +
      '### User\n\nthe request\n\n### Assistant\n\nthe answer\n\n### User\n\ntyped while busy',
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
})

test('a move to agy changes nothing on no, and on yes says how to go back', async (t) => {
  const home = temporaryDirectory(t)
  const claude = join(home, '.claude-a')
  const saved = join(claude, 'projects', 'slug', 'old-id.jsonl')
  mkdirSync(join(claude, 'projects', 'slug'), { recursive: true })
  writeFileSync(saved, JSON.stringify(said('user', 'the request')))
  const seen = join(home, 'seen')
  writeFileSync(
    join(home, 'agy'),
    `#!${process.execPath}
    const fs = require('node:fs'), prompt = process.argv.at(-1)
    const file = /Read the file (\\S+)/.exec(prompt)[1]
    fs.writeFileSync(${JSON.stringify(seen)}, file + '\\n' + (fs.statSync(file).mode & 0o777) + '\\n' + fs.readFileSync(file, 'utf8'))`,
  )
  chmodSync(join(home, 'agy'), 0o755)
  // Each test file runs in its own process, so these need no restoring.
  process.env['PATH'] = [home, process.env['PATH']].join(delimiter)
  process.env['MTHOP_AGY_BIN'] = join(home, 'none')
  const bus = new Bus(join(home, 'bus'))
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
    resumeFromBrief(bus, 'api', accounts, options, join(home, 'bus'), () => Promise.resolve(yes))
  const stderr = t.mock.method(process.stderr, 'write', () => true)

  const unchanged = bus.session('api')
  assert.equal(await move(false), undefined)
  assert.deepEqual(bus.session('api'), unchanged)
  assert.equal(existsSync(join(home, 'bus', 'briefs')), false)

  assert.equal((await move(true))?.exitCode, 0)
  const [file = '', mode, ...content] = readFileSync(seen, 'utf8').split('\n')
  assert.equal(Number(mode), 0o600)
  assert.match(content.join('\n'), /the request/)
  assert.equal(existsSync(file), false)
  assert.equal(bus.session('api').account, 'agy')
  assert.match(String(stderr.mock.calls.at(-1)?.arguments[0]), /--new -- --resume old-id\n$/)
  assert.equal(readFileSync(saved, 'utf8'), JSON.stringify(said('user', 'the request')))
  assert.equal(statSync(join(home, 'bus', 'briefs')).mode & 0o777, 0o700)
})
