import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAgyUsage, parseClaudeUsage } from '../src/usage.ts'

test('reads what is left of a Claude plan, and ignores other lines', () => {
  const output = `You are currently using your subscription

Current session: 5% used · resets 4pm (Asia/Dubai)
Current week (all models): 47% used · day 4 of 7 · resets Dec 26 at 2pm (Asia/Dubai)
Current week (Fable): 0% used · resets Dec 26 at 2pm (Asia/Dubai)

  59%  Review sessions active over many hours`
  assert.deepEqual(parseClaudeUsage(output), [
    {
      name: '',
      limits: [
        { window: '5h', percentLeft: 95, resets: '4pm (Asia/Dubai)' },
        { window: 'week', percentLeft: 53, resets: 'Dec 26 at 2pm (Asia/Dubai)' },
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
})

test('makes nothing up when the answer is in another format', () => {
  assert.deepEqual(parseClaudeUsage('Unknown command'), [{ name: '', limits: [] }])
  for (const output of ['', 'null', '{}', '{"command":{"data":{"groups":[null]}}}']) {
    assert.ok(parseAgyUsage(output).every((group) => group.limits.length === 0))
  }
})
