import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAgyUsage, parseClaudeUsage } from '../src/usage.ts'

test('reads what is left of a Claude plan, and ignores other lines', () => {
  const output = `You are currently using your subscription

Current session: 5% used · resets 4pm (Asia/Dubai)
Current week (all models): 47% used · day 4 of 7 · resets Dec 26 at 2pm (Asia/Dubai)
Current week (Fable): 0% used · resets Dec 26 at 2pm (Asia/Dubai)

  59%  Review sessions active over many hours`
  assert.deepEqual(parseClaudeUsage(output, Date.parse('2026-12-25T10:00:00Z')), [
    {
      name: '',
      limits: [
        {
          window: '5h',
          percentLeft: 95,
          resets: '4pm (Asia/Dubai)',
          resetsAt: Date.parse('2026-12-25T12:00:00Z'),
        },
        {
          window: 'week',
          percentLeft: 53,
          resets: 'Dec 26 at 2pm (Asia/Dubai)',
          resetsAt: Date.parse('2026-12-26T10:00:00Z'),
        },
      ],
    },
  ])
})

test('reads what is left of each agy model group', () => {
  const buckets = [
    { window: 'weekly', remaining_fraction: 0.767, reset_time: '2026-12-28T16:15:56Z' },
    { window: '5h', remaining_fraction: 1 },
    { window: 'monthly', remaining_fraction: 1 },
  ]
  const output = JSON.stringify({ command: { data: { groups: [{ name: 'Gemini', buckets }] } } })
  const [group] = parseAgyUsage(output)
  assert.equal(group?.name, 'Gemini')
  assert.deepEqual(
    group.limits.map(({ window, percentLeft }) => [window, percentLeft]),
    [
      ['week', 77],
      ['5h', 100],
    ],
  )
  assert.match(group.limits[0]?.resets ?? '', /^Dec 2\d/)
  assert.equal(group.limits[1]?.resets, '')
  assert.deepEqual(
    group.limits.map(({ resetsAt }) => resetsAt),
    [Date.parse('2026-12-28T16:15:56Z'), null],
  )
})

test('takes the time of a Claude reset only when the words can mean one moment', () => {
  const now = Date.parse('2026-12-31T22:00:00Z')
  const resetsAt = (window: string, words: string) => {
    const line = `Current ${window}: 1% used · resets ${words}`
    return parseClaudeUsage(line, now)[0]?.limits[0]?.resetsAt
  }
  const week = 'week (all models)'
  assert.equal(resetsAt('session', '1:30am (UTC)'), Date.parse('2027-01-01T01:30:00Z'))
  assert.equal(resetsAt(week, 'Jan 2, 9am (UTC)'), Date.parse('2027-01-02T09:00:00Z'))
  for (const words of ['9am (UTC)', 'Dec 20 at 2pm (UTC)', '11pm (Mars/Base)', 'in 3 hours']) {
    assert.equal(resetsAt('session', words), null, words)
  }
})

test('makes nothing up when the answer is in another format', () => {
  assert.deepEqual(parseClaudeUsage('Unknown command'), [{ name: '', limits: [] }])
  for (const output of ['', 'null', '{}', '{"command":{"data":{"groups":[null]}}}']) {
    assert.ok(parseAgyUsage(output).every((group) => group.limits.length === 0))
  }
})
