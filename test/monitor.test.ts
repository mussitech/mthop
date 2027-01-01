import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Bus } from '../src/bus.ts'
import {
  classifyHostHealth,
  parseLinuxMeminfo,
  parseSwapUsage,
  parseVmStat,
} from '../src/monitor/host.ts'
import { estimateCostUsd, modelContextLimit, modelPricing } from '../src/monitor/pricing.ts'
import {
  collectSessionTree,
  detectOrphans,
  parseElapsedSeconds,
  parsePsOutput,
} from '../src/monitor/processes.ts'
import {
  type DashboardState,
  renderDashboard,
  renderOnce,
  sortedAndFilteredRows,
  stripAnsi,
  visibleWidth,
} from '../src/monitor/render.ts'
import { TranscriptCache } from '../src/monitor/telemetry.ts'
import type { MonitorSnapshot } from '../src/monitor/types.ts'
import { DataFolder } from '../src/private.ts'
import { busWithTwoSessions, session, temporaryDirectory } from './helpers.ts'

const GIB = 1024 ** 3
const MIB = 1024 ** 2

test('bus.monitorStats counts pending messages and overdue unanswered asks', (t) => {
  const bus = busWithTwoSessions(t)
  // Due before it is asked, so that the reminder needs no wait.
  const q1 = bus.ask('a', 'b', 'overdue question', -1)
  const q2 = bus.ask('a', 'b', 'answered question', 10)
  bus.ask('b', 'a', 'not due yet', 60_000)
  bus.reply('b', q2.id, 'here is the answer')
  bus.send('a', 'b', 'extra pending')

  const stats = bus.monitorStats(q1.sentAt + 5000)
  // a received: "not due yet" + reply to q2 = 2 pending; q1 is overdue unanswered.
  assert.deepEqual(stats.get('a'), { pending: 2, overdueAsks: 1 })
  // b received: q1 + q2 + "extra pending" = 3 pending.
  assert.deepEqual(stats.get('b'), { pending: 3, overdueAsks: 0 })

  // The reminder is one more message for a, and answers nothing.
  bus.remind('a')
  assert.deepEqual(bus.monitorStats(q1.sentAt + 5000).get('a'), { pending: 3, overdueAsks: 1 })
  bus.closeQuestions('a', [q1.id])
  assert.deepEqual(bus.monitorStats(q1.sentAt + 5000).get('a'), { pending: 3, overdueAsks: 0 })
})

test('pricing and context limits match Claude, Gemini and fallback models', () => {
  const opus = modelPricing('claude-opus-4-1')
  const opus5 = modelPricing('claude-opus-5-6')
  const sonnet = modelPricing('claude-sonnet-4-5')
  const haiku = modelPricing('claude-haiku-4-5')
  const geminiPro = modelPricing('gemini-pro-orchestrator-neon')
  const geminiFlash = modelPricing('gemini-flash-helium')
  const fallback = modelPricing('unknown-model-x')

  assert.ok(opus.output > opus.input)
  assert.ok(opus.cacheWrite > opus.input)
  assert.ok(opus.cacheRead < opus.input)
  assert.ok(opus5.input < opus.input)
  assert.ok(sonnet.input < opus.input && sonnet.input > haiku.input)
  assert.ok(geminiFlash.input < geminiPro.input)
  assert.deepEqual(fallback, sonnet)

  const cost = estimateCostUsd('claude-sonnet-4-5', {
    input: 1_000_000,
    output: 100_000,
    cacheRead: 2_000_000,
    cacheWrite: 0,
  })
  assert.ok(Math.abs(cost - (3 + 1.5 + 0.6)) < 1e-6)

  assert.equal(modelContextLimit('claude-sonnet-4-5'), 200_000)
  assert.equal(modelContextLimit('claude-sonnet-4-5', 210_000), 256_000)
  assert.equal(modelContextLimit('claude-sonnet-4-5', 300_000), 1_000_000)
  assert.equal(modelContextLimit('claude-opus-5-6'), 256_000)
  assert.equal(modelContextLimit('claude-opus-5-6', 209_000), 256_000)
  assert.equal(modelContextLimit('claude-opus-5-6', 270_000), 1_000_000)
  assert.equal(modelContextLimit('claude-opus-4-6-1m'), 1_000_000)
  assert.equal(modelContextLimit('gemini-pro-orchestrator-neon'), 1_000_000)
  assert.equal(modelContextLimit('gemini-flash-helium'), 1_000_000)
})

test('host memory parsers and health classification', () => {
  const vmStat = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                                   1000.',
    'Pages inactive:                               2000.',
    'Pages speculative:                             500.',
    'Pages wired down:                             3000.',
    'Pages purgeable:                               200.',
    'Anonymous pages:                              4000.',
    'Pages occupied by compressor:                 1200.',
  ].join('\n')
  const parsedVm = parseVmStat(vmStat, 16 * GIB)
  assert.equal(parsedVm.memUsedBytes, (4000 + 3000 + 1200 - 200) * 16384)

  const swap = parseSwapUsage('total = 7168.00M  used = 5603.12M  free = 1564.88M  (encrypted)')
  assert.ok(Math.abs(swap.totalBytes - 7 * GIB) < MIB)
  assert.ok(Math.abs(swap.usedBytes - 5603.12 * MIB) < MIB)

  const swapG = parseSwapUsage('total = 8.0G  used = 2.5G  free = 5.5G')
  assert.equal(swapG.totalBytes, 8 * GIB)
  assert.equal(swapG.usedBytes, 2.5 * GIB)

  const swapK = parseSwapUsage('total = 2048K  used = 1024K  free = 1024K')
  assert.equal(swapK.totalBytes, 2048 * 1024)
  assert.equal(swapK.usedBytes, 1024 * 1024)

  const meminfo = [
    'MemTotal:       16777216 kB',
    'MemAvailable:    4194304 kB',
    'SwapTotal:       8388608 kB',
    'SwapFree:        4194304 kB',
  ].join('\n')
  const parsedLinux = parseLinuxMeminfo(meminfo)
  assert.equal(parsedLinux.memTotalBytes, 16 * GIB)
  assert.equal(parsedLinux.memUsedBytes, 12 * GIB)
  assert.equal(parsedLinux.swapTotalBytes, 8 * GIB)
  assert.equal(parsedLinux.swapUsedBytes, 4 * GIB)

  // Normal macOS historical swap with pressureLevel 1 and RAM < 78% stays ok.
  const ok = classifyHostHealth({
    cpuPercent: 20,
    load1m: 2,
    cores: 8,
    memPercent: 69,
    swapUsedBytes: 5.5 * GIB,
    pressureLevel: 1,
  })
  assert.equal(ok.level, 'ok')
  assert.deepEqual(ok.reasons, [])

  const degraded = classifyHostHealth({
    cpuPercent: 86,
    load1m: 12,
    cores: 8,
    memPercent: 85,
    swapUsedBytes: 5.6 * GIB,
    pressureLevel: 2,
  })
  assert.equal(degraded.level, 'degraded')
  assert.ok(degraded.reasons.includes('RAM 85%'))
  assert.ok(degraded.reasons.includes('swap 5.6G'))
  assert.ok(degraded.reasons.includes('CPU 86%'))
  assert.ok(degraded.reasons.includes('mem pressure warn'))
  assert.ok(degraded.reasons.includes('load 12.0/8c'))

  const swapHigh = classifyHostHealth({
    cpuPercent: 20,
    load1m: 2,
    cores: 8,
    memPercent: 60,
    swapUsedBytes: 12.5 * GIB,
    pressureLevel: 1,
  })
  assert.equal(swapHigh.level, 'degraded')
  assert.ok(swapHigh.reasons.includes('swap 12.5G'))

  const swapAndRam = classifyHostHealth({
    cpuPercent: 20,
    load1m: 2,
    cores: 8,
    memPercent: 78,
    swapUsedBytes: 4.2 * GIB,
    pressureLevel: 1,
  })
  assert.equal(swapAndRam.level, 'degraded')
  assert.ok(swapAndRam.reasons.includes('swap 4.2G'))

  const critical = classifyHostHealth({
    cpuPercent: 40,
    load1m: 4,
    cores: 8,
    memPercent: 93,
    swapUsedBytes: 17 * GIB,
    pressureLevel: 4,
  })
  assert.equal(critical.level, 'critical')
  assert.ok(critical.reasons.includes('RAM 93%'))
  assert.ok(critical.reasons.includes('mem pressure critical'))
  assert.ok(critical.reasons.includes('swap 17.0G'))
})

test('process parser, tree aggregation and orphan detection', () => {
  assert.equal(parseElapsedSeconds('abc-01:00'), 0)
  assert.equal(parseElapsedSeconds('02-01:10:00'), 2 * 86_400 + 3600 + 600)

  const ps = [
    '  100     1   0.5   51200 ttys001     01:02:03 /usr/bin/node /usr/local/bin/mthop run claude',
    '  101   100   4.2  409600 ttys001     01:02:00 /Users/u/.local/bin/claude --name demo',
    '  102   101   0.0   10240 ttys001        05:00 -zsh',
    '  103   101   0.1   15360 ttys001        05:00 node /opt/mthop/dist/cli.js listen',
    '  104   101   5.0  102400 ttys001        02:00 node build.js',
    '  200     1   1.0  307200 ??       02-01:10:00 /Users/u/.local/bin/claude --resume',
    '  201   500   0.3  204800 ttys009        15:30 /Users/u/.local/bin/agy',
    '  202     1   0.2   80000 ??             20:00 grep claude',
    '  203     1   0.2   90000 ??             20:00 /opt/claude-mem/daemon',
    '  204     1   0.1   50000 ??             20:00 /Applications/Cursor.app/Contents/MacOS/Cursor Helper',
    '  205     1   0.1   40000 ??             10:00 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer',
  ].join('\n')

  const procs = parsePsOutput(ps)
  assert.equal(procs.length, 11)
  const proc5 = procs[5]
  assert.ok(proc5)
  assert.equal(proc5.elapsedSec, 2 * 86_400 + 3600 + 600)
  assert.equal(proc5.rssBytes, 307_200 * 1024)
  assert.equal(
    procs[10]?.args,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer',
  )

  const tree = collectSessionTree(procs, 100)
  assert.deepEqual(
    [...tree.pids].sort((a, b) => a - b),
    [100, 101, 102, 103, 104],
  )
  // Direct main claude process (101) is summed in totals but excluded from notable children.
  assert.equal(tree.rssBytes, (51_200 + 409_600 + 10_240 + 15_360 + 102_400) * 1024)
  assert.ok(Math.abs(tree.cpuPercent - (0.5 + 4.2 + 0.0 + 0.1 + 5.0)) < 1e-6)
  assert.equal(tree.children.length, 1)
  assert.ok(tree.children.some((c) => c.pid === 104))
  assert.ok(!tree.children.some((c) => c.pid === 101)) // direct main claude excluded
  assert.ok(!tree.children.some((c) => c.pid === 102)) // zsh excluded
  assert.ok(!tree.children.some((c) => c.pid === 103)) // mthop listen excluded

  const orphans = detectOrphans(procs, [100])
  assert.equal(orphans.length, 2)
  const detached = orphans.find((o) => o.pid === 200)
  const unmanaged = orphans.find((o) => o.pid === 201)
  assert.ok(detached)
  assert.ok(unmanaged)
  assert.equal(detached.reason, 'detached')
  assert.equal(detached.tool, 'claude')
  assert.equal(unmanaged.reason, 'unmanaged')
  assert.equal(unmanaged.tool, 'agy')
})

test('orphans are only processes whose parent died, not those of a live program', () => {
  const ps = [
    '    1     0   0.0   10240 ?        10:00:00 /sbin/init',
    '  900     1   0.0   10240 ?        10:00:00 /usr/lib/systemd/systemd --user',
    // Live parents without a terminal: a browser bridge and the worker of a plugin
    '  910   900   1.0  204800 ?        01:00:00 /opt/brave.com/brave/brave',
    '  911   910   0.0   56320 ?           35:00 /home/u/.local/bin/claude --chrome-native-host',
    '  920   900   0.1   81920 ?        01:00:00 /home/u/.bun/bin/bun /home/u/.claude/plugins/claude-mem/worker.cjs',
    '  921   920   0.1  163840 ?           07:00 /home/u/.local/bin/claude --output-format stream-json',
    // Started by hand in a terminal
    '  930   900   0.5  102400 ?        01:00:00 /opt/warp/warp',
    '  931   930   0.0    5120 pts/1    01:00:00 bash --rcfile /dev/fd/63',
    '  932   931   0.5  307200 pts/1       39:00 claude --continue',
    // Adopted by the user manager, directly and through a wrapper shell
    '  940   900   0.1  102400 ?           20:00 /home/u/.local/bin/claude --resume',
    '  950   900   0.0    2048 ?           20:00 /bin/bash -c claude -p hi',
    '  951   950   0.1   92160 ?           20:00 claude -p hi',
    // The terminal closed, but the process still names it
    '  960   900   0.1   81920 pts/7       20:00 /home/u/.local/bin/agy',
  ].join('\n')

  const orphans = detectOrphans(parsePsOutput(ps), [])
  assert.deepEqual(
    orphans.map((o) => [o.pid, o.reason]),
    [
      [940, 'detached'],
      [951, 'detached'],
      [960, 'detached'],
      [932, 'unmanaged'],
    ],
  )
})

test('collectSessionTree extracts real background tasks and excludes tool infrastructure', () => {
  const ps = [
    '  100     1   0.5   51200 ttys001  02:00:00 /usr/bin/node /usr/local/bin/mthop run claude',
    '  101   100   4.0  400000 ttys001  02:00:00 /Users/u/.local/bin/claude --name demo',
    // Real bg task 1: zsh snapshot -> admin-live.sh (tiny 2 MB, 0% CPU)
    '  110   101   0.0    1024 ttys001     18:00 /bin/zsh -c source /u/.claude-work/shell-snapshots/snapshot-zsh-1.sh',
    '  111   110   0.0    2048 ttys001     18:00 bash /private/tmp/claude-501/s/admin-live.sh abc123',
    // Real bg task 2: zsh snapshot -> time -> node -> chromium (aggregated RAM)
    '  120   101   0.0    1024 ttys001     05:00 /bin/zsh -c source /u/.claude-work/shell-snapshots/snapshot-zsh-2.sh',
    '  121   120   0.0     512 ttys001     05:00 /usr/bin/time node run-e2e.mjs',
    '  122   121   2.5  102400 ttys001     05:00 node /app/run-e2e.mjs',
    '  123   122   8.0  204800 ttys001     04:55 /opt/chromium/chromium_headless_shell --headless',
    // Excluded infrastructure
    '  130   101   0.0    2048 ttys001     01:00 caffeinate -i -t 300',
    '  131   101   0.0    6144 ttys001  01:00:00 /Applications/Pulse.app/Contents/MacOS/Pulse mcp',
    '  132   101   0.0   35840 ttys001  01:00:00 node /opt/mcp-servers/trello/build/index.js',
    '  133   101   0.0   40960 ttys001  01:00:00 npm exec @mussitech/mailmoth@0.4.1 mcp',
    '  134   101   0.0   51200 ttys001     00:30 /opt/node /opt/mthop/dist/cli.js hook',
    '  135   101   0.0    1024 ttys001  07:00:00 /bin/sh -c exec 3<&0; "$@" & watcher=$!;',
    '  136   135   0.0    6144 ttys001  07:00:00 /opt/homebrew/bin/git -c protocol.ext.allow=never status',
    '  137   101   0.0   45056 ttys001  01:00:00 node -e const f=require("fs"),p=require("path"),o=require("os");',
    '  138   101   0.0   97280 ttys001     00:01 /usr/bin/node /u/.claude-work/hooks/pulse-statusline-tee.mjs',
    '  139   101   0.0    4096 ttys001     00:02 node /opt/mthop/dist/cli.js send other secret',
  ].join('\n')

  const procs = parsePsOutput(ps)
  const tree = collectSessionTree(procs, 100)
  assert.equal(tree.backgroundTasks.length, 2)

  const e2e = tree.backgroundTasks.find((t) => t.pid === 120)
  assert.ok(e2e)
  assert.equal(e2e.label, 'run-e2e.mjs')
  assert.equal(e2e.rssBytes, (1024 + 512 + 102_400 + 204_800) * 1024)
  assert.ok(Math.abs(e2e.cpuPercent - 10.5) < 1e-6)

  const admin = tree.backgroundTasks.find((t) => t.pid === 110)
  assert.ok(admin)
  assert.equal(admin.label, 'admin-live.sh')
  assert.equal(admin.rssBytes, (1024 + 2048) * 1024)
  assert.equal(admin.elapsedSec, 18 * 60)
})

test('incremental Claude transcript reader deduplicates, reads subagents and tail-reads oversized files', (t) => {
  const dir = temporaryDirectory(t)
  const transcriptPath = join(dir, 'session.jsonl')
  const subDir = join(dir, 'session', 'subagents')
  mkdirSync(subDir, { recursive: true })

  const now = Date.now()
  const t1 = new Date(now - 2 * 60_000).toISOString()
  const t2 = new Date(now - 30_000).toISOString()

  const lines = [
    JSON.stringify({
      type: 'assistant',
      timestamp: t1,
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: 0,
        },
      },
    }),
    // Duplicate streaming chunk with updated output_tokens
    JSON.stringify({
      type: 'assistant',
      timestamp: t1,
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 100,
          output_tokens: 200,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: 0,
          output_tokens_details: { thinking_tokens: 30 },
        },
      },
    }),
  ]
  writeFileSync(transcriptPath, `${lines.join('\n')}\n`)

  const subPath = join(subDir, 'agent-abc.jsonl')
  const subMetaPath = join(subDir, 'agent-abc.meta.json')
  writeFileSync(
    subMetaPath,
    JSON.stringify({
      agentType: 'coder',
      description: 'implement feature',
      model: 'claude-haiku-4-5',
      finished: false,
    }),
  )
  writeFileSync(
    subPath,
    `${JSON.stringify({
      type: 'assistant',
      timestamp: t2,
      message: {
        id: 'sub_1',
        model: 'claude-haiku-4-5',
        usage: {
          input_tokens: 500,
          output_tokens: 100,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    })}\n`,
  )

  // Add a finished subagent whose meta.finished is true — must always be 'done'.
  const doneSubPath = join(subDir, 'agent-done.jsonl')
  writeFileSync(
    join(subDir, 'agent-done.meta.json'),
    JSON.stringify({ agentType: 'analyst', model: 'claude-haiku-4-5', finished: true }),
  )
  writeFileSync(
    doneSubPath,
    `${JSON.stringify({
      type: 'assistant',
      timestamp: t2,
      message: {
        id: 'sub_done',
        model: 'claude-haiku-4-5',
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    })}\n`,
  )

  const cache = new TranscriptCache({ maxInitialBytes: 4096 })
  const first = cache.readClaudeSession(transcriptPath, '1h', now)
  assert.ok(first)
  assert.equal(first.partial, false)
  assert.equal(first.tokens.turns, 3) // 1 deduped parent turn + 2 subagent turns
  assert.equal(first.tokens.output, 320) // 200 (latest chunk) + 100 + 20
  assert.equal(first.tokens.thinking, 30)
  assert.equal(first.contextTokens, 1000)
  assert.equal(first.activeSubagents, 1)
  assert.equal(first.windowSubagents, 2)
  assert.equal(first.totalSubagents, 2)
  const firstSub = first.subagents[0]
  assert.ok(firstSub)
  assert.equal(firstSub.role, 'coder')
  assert.equal(firstSub.status, 'active')
  const finishedSub = first.subagents.find((s) => s.id === 'done')
  assert.ok(finishedSub)
  assert.equal(finishedSub.status, 'done')
  assert.ok(first.cacheHitPercent !== null)

  // Incremental append with an incomplete trailing line ignored until newline arrives
  const appendComplete = `${JSON.stringify({
    type: 'assistant',
    timestamp: t2,
    message: {
      id: 'msg_2',
      model: 'claude-sonnet-4-5',
      usage: {
        input_tokens: 200,
        output_tokens: 100,
        cache_read_input_tokens: 1800,
        cache_creation_input_tokens: 0,
      },
    },
  })}\n`
  appendFileSync(transcriptPath, `${appendComplete}{"partial":true`)

  const second = cache.readClaudeSession(transcriptPath, '1h', now)
  assert.ok(second)
  assert.equal(second.tokens.turns, 4)
  assert.equal(second.contextTokens, 2000)

  // Oversized file triggers tail read and marks partial = true
  const bigPath = join(dir, 'big.jsonl')
  const pad = JSON.stringify({ type: 'user', padding: 'x'.repeat(2000) })
  const tailLine = JSON.stringify({
    type: 'assistant',
    timestamp: t2,
    message: {
      id: 'msg_tail',
      model: 'claude-opus-4-1',
      usage: {
        input_tokens: 50,
        output_tokens: 20,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 0,
      },
    },
  })
  writeFileSync(bigPath, `${pad}\n${pad}\n${pad}\n${tailLine}\n`)
  const bigRead = cache.readClaudeSession(bigPath, '1h', now)
  assert.ok(bigRead)
  assert.equal(bigRead.partial, true)
  assert.equal(bigRead.tokens.turns, 1)
  assert.equal(bigRead.model, 'claude-opus-4-1')
})

test('incremental agy transcript reader parses PLANNER_RESPONSE and discovers subagents', (t) => {
  const dir = temporaryDirectory(t)
  const parentId = '11111111-1111-1111-1111-111111111111'
  const childId = '22222222-2222-2222-2222-222222222222'
  const parentLog = join(dir, parentId, '.system_generated', 'logs')
  const childLog = join(dir, childId, '.system_generated', 'logs')
  mkdirSync(parentLog, { recursive: true })
  mkdirSync(childLog, { recursive: true })

  const now = Date.now()
  const ts = new Date(now - 20_000).toISOString()

  writeFileSync(
    join(parentLog, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: ts,
        model: 'gemini-pro-orchestrator-neon',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 100,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'worker', TypeName: 'dev' } }],
      }),
      // Duplicate step_index with updated tokens
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: ts,
        model: 'gemini-pro-orchestrator-neon',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 250,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: ts,
        content: `Started subagent {"conversationId": "${childId}"}`,
      }),
    ].join('\n') + '\n',
  )

  writeFileSync(
    join(childLog, 'transcript.jsonl'),
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts,
      model: 'gemini-flash-helium',
      input_tokens: 500,
      cache_read_tokens: 500,
      output_tokens: 80,
    })}\n`,
  )

  const cache = new TranscriptCache({ agyBrainDir: dir })
  const snap = cache.readAgySession(parentId, '1h', now)
  assert.ok(snap)
  assert.equal(snap.tokens.turns, 2)
  assert.equal(snap.tokens.output, 330)
  assert.equal(snap.contextTokens, 5000)
  assert.equal(snap.contextLimit, 1_000_000)
  // Finished PLANNER_RESPONSE without tool_calls is always 'done'.
  assert.equal(snap.activeSubagents, 0)
  assert.equal(snap.windowSubagents, 1)
  const agySub = snap.subagents[0]
  assert.ok(agySub)
  assert.equal(agySub.id, childId)
  assert.equal(agySub.role, 'worker')
  assert.equal(agySub.model, 'gemini-flash-helium')
  assert.equal(agySub.status, 'done')
})

function sampleSnapshot(): MonitorSnapshot {
  const now = Date.now()
  return {
    window: '1h',
    generatedAt: now,
    host: {
      level: 'degraded',
      reasons: ['RAM 85%', 'swap 5.6G'],
      cpuPercent: 42,
      load1m: 3.2,
      load5m: 2.8,
      cores: 8,
      memUsedBytes: 27.2 * GIB,
      memTotalBytes: 32 * GIB,
      memPercent: 85,
      swapUsedBytes: 5.6 * GIB,
      swapTotalBytes: 8 * GIB,
      pressureLevel: 2,
      sampledAt: now,
    },
    sessions: [
      {
        name: 'mussi-platform',
        account: 'claude-work',
        tool: 'claude',
        cwd: '/Users/dev/mussi-platform',
        pid: 1234,
        status: 'listening',
        health: 'working',
        model: 'claude-opus-5-6',
        limited: false,
        usedAt: now - 10_000,
        lastActivityAt: now - 5000,
        idleMs: 5000,
        rssBytes: 1.2 * GIB,
        cpuPercent: 18.5,
        children: [{ pid: 1235, name: 'node', cpuPercent: 18, rssBytes: 120 * MIB }],
        backgroundTasks: [
          {
            pid: 1236,
            label: 'admin-live.sh',
            elapsedSec: 18 * 60,
            cpuPercent: 0.2,
            rssBytes: 3 * MIB,
          },
        ],
        subagents: [
          {
            id: 'sub1',
            role: 'coder',
            model: 'claude-sonnet-4-5',
            status: 'active',
            startedAt: now - 120_000,
            lastActivityAt: now - 3000,
            durationMs: 117_000,
            tokens: {
              input: 1000,
              output: 500,
              cacheRead: 9000,
              cacheWrite: 100,
              thinking: 50,
              total: 10_650,
              costUsd: 0.42,
              turns: 3,
            },
            contextTokens: 10_100,
          },
        ],
        activeSubagents: 1,
        windowSubagents: 2,
        totalSubagents: 4,
        tokens: {
          input: 10_000,
          output: 5_000,
          cacheRead: 90_000,
          cacheWrite: 1_000,
          thinking: 200,
          total: 106_200,
          costUsd: 3.5,
          turns: 12,
        },
        windowTokens: {
          input: 10_000,
          output: 5_000,
          cacheRead: 90_000,
          cacheWrite: 1_000,
          thinking: 200,
          total: 106_200,
          costUsd: 3.5,
          turns: 12,
        },
        hourlyUsd: 3.5,
        burnSharePercent: 100,
        contextTokens: 164_000,
        contextLimit: 200_000,
        contextPercent: 82,
        cacheHitPercent: 89.1,
        pendingMessages: 2,
        overdueAsks: 1,
        partialTranscript: true,
        sparkline: [0, 0.2, 0.4, 0.8, 1.0, 0.6, 0.3, 0.5, 0.9, 1.2, 0.7, 0.4],
        flags: ['ctx', 'overdue', 'burn'],
      },
    ],
    orphans: [
      {
        pid: 9999,
        tool: 'claude',
        tty: '??',
        elapsedSec: 7200,
        cpuPercent: 0.2,
        rssBytes: 310 * MIB,
        reason: 'detached',
      },
    ],
    quota: [
      {
        account: 'claude-work',
        tool: 'claude',
        groups: [
          {
            name: '',
            limits: [
              { window: '5h', percentLeft: 72, resets: '5pm', resetsAt: null },
              { window: 'week', percentLeft: 44, resets: 'Fri', resetsAt: null },
            ],
          },
        ],
        updatedAt: now,
        loading: false,
      },
    ],
    quotaEnabled: true,
    alerts: [
      {
        level: 'warn',
        code: 'host-degraded',
        subject: 'host',
        message: 'host degraded: RAM 85%, swap 5.6G',
      },
    ],
    totalHourlyUsd: 3.5,
    totalWindowTokens: 106_200,
    activeSessions: 1,
    activeSubagents: 1,
    totalWindowSubagents: 2,
    totalBackgroundTasks: 1,
    globalSparkline: [0, 0.2, 0.4, 0.8, 1.0, 0.6, 0.3, 0.5, 0.9, 1.2, 0.7, 0.4],
  }
}

test('renderer aligns box borders at 80 and 120 cols with and without ANSI color', () => {
  const snap = sampleSnapshot()
  const baseState: DashboardState = {
    sort: 'burn',
    filter: 'all',
    selectedIndex: 0,
    scrollOffset: 0,
    expanded: false,
    killPrompt: null,
    statusMessage: null,
    insideSession: false,
  }

  for (const width of [80, 118]) {
    for (const color of [true, false]) {
      const lines = renderDashboard(snap, baseState, { width, height: 28, color })
      for (const line of lines) {
        assert.equal(
          visibleWidth(line),
          width,
          `width=${width} color=${color} line="${stripAnsi(line)}"`,
        )
      }
      const plain = lines.map(stripAnsi).join('\n')
      assert.match(plain, /DEGRADED/)
      assert.match(plain, /RAM 85%/)
      assert.match(plain, /mussi-platform/)
      assert.match(plain, /Subs 1 active · 2 in 1h · 4 total/)
      assert.match(plain, /Ctx 164k\/200k \(82%\)/)
      assert.match(plain, /k kill/)
      assert.match(plain, /q quit/)
      if (width === 80) {
        assert.match(plain, /LD 3\.2\/2\.8/)
      }
      if (width === 118) {
        assert.match(plain, /1 bg/)
        assert.match(plain, / BG /)
        assert.match(plain, /BG 1: admin-live\.sh/)
      }

      const expandedLines = renderDashboard(
        snap,
        { ...baseState, expanded: true },
        { width, height: 32, color },
      )
      for (const line of expandedLines) {
        assert.equal(
          visibleWidth(line),
          width,
          `expanded width=${width} color=${color} line="${stripAnsi(line)}"`,
        )
      }
      const expPlain = expandedLines.map(stripAnsi).join('\n')
      assert.match(expPlain, /SUBAGENTS/)
      assert.match(expPlain, /BACKGROUND TASKS/)
      assert.match(expPlain, /admin-live\.sh/)
      assert.match(expPlain, /Ctx 164k\/200k \(82%\)/)
    }
  }

  const zeroActiveSnap = sampleSnapshot()
  const firstSession = zeroActiveSnap.sessions[0]
  assert.ok(firstSession)
  firstSession.activeSubagents = 0
  firstSession.windowSubagents = 10
  const zeroActiveOut = renderOnce(zeroActiveSnap, { width: 100, color: false })
  assert.match(zeroActiveOut, /0\/10/)
  assert.match(zeroActiveOut, /Subs 0 active · 10 in 1h · 4 total/)

  assert.equal(stripAnsi('\u001b]0;title\u0007\u001b[31mred\u001b[0m'), 'red')
  const lockedLines = renderDashboard(
    snap,
    { ...baseState, insideSession: true },
    { width: 80, height: 28, color: false },
  )
  assert.match(lockedLines.join('\n'), /k locked/)

  const cache = new TranscriptCache()
  assert.equal(cache.readClaudeSession('/nonexistent/mthop-toctou.jsonl', '1h'), null)

  const once = renderOnce(snap, { width: 100, color: false })
  assert.ok(once.endsWith('\n'))
})

test('unmanaged sessions are listed apart from orphans and are not alerts', () => {
  const snap = sampleSnapshot()
  snap.orphans.push({
    pid: 8888,
    tool: 'claude',
    tty: 'pts/1',
    elapsedSec: 600,
    cpuPercent: 0.2,
    rssBytes: 300 * MIB,
    reason: 'unmanaged',
  })

  const all = renderOnce(snap, { width: 118, color: false })
  assert.match(all, /1 orphans/)
  assert.match(all, /UNMANAGED \(1\) {2}ORPHANS \(1\)/)
  assert.match(all, /✕ +orphan:claude#9999/)
  assert.match(all, /○ +claude#8888/)

  const rows = sortedAndFilteredRows(snap, 'burn', 'alerts')
  assert.deepEqual(
    rows.flatMap((row) => (row.kind === 'orphan' ? [row.orphan.pid] : [])),
    [9999],
  )
})

test('CLI monitor --json and --once succeed without exposing conversation body text', (t) => {
  const home = temporaryDirectory(t)
  const bus = new Bus(DataFolder.resolve(home))
  bus.register(session({ name: 'secret-chat', account: 'claude', pid: process.pid }))
  bus.recordConversation('secret-chat', 'conv-123', null, 'TOP_SECRET_LAST_TEXT')
  bus.recordLimit('secret-chat', 'TOP_SECRET_LIMIT_TEXT')
  bus.register(session({ name: 'other', account: 'claude', pid: process.pid }))
  bus.send('other', 'secret-chat', 'TOP_SECRET_MESSAGE_BODY')
  bus.close()

  const cliPath = join(process.cwd(), 'src', 'cli.ts')
  const env = { ...process.env, MTHOP_HOME: home, NO_COLOR: '1' }

  const jsonRun = spawnSync(
    process.execPath,
    [cliPath, 'monitor', '--json', '--no-quota', '-w', '1h', '-s', 'ram', '-f', 'all'],
    { env, encoding: 'utf8' },
  )
  assert.equal(jsonRun.status, 0, jsonRun.stderr)
  assert.ok(!jsonRun.stdout.includes('TOP_SECRET_LAST_TEXT'))
  assert.ok(!jsonRun.stdout.includes('TOP_SECRET_MESSAGE_BODY'))
  assert.ok(!jsonRun.stdout.includes('TOP_SECRET_LIMIT_TEXT'))
  assert.ok(!jsonRun.stdout.includes('"command"'))
  assert.ok(!jsonRun.stdout.includes('"limit"'))
  const parsed = JSON.parse(jsonRun.stdout) as MonitorSnapshot
  assert.equal(parsed.window, '1h')
  assert.equal(parsed.quotaEnabled, false)
  assert.ok(parsed.host.memTotalBytes > 0)
  assert.equal(parsed.sessions.length, 2)
  assert.equal(parsed.sessions.find((s) => s.name === 'secret-chat')?.pendingMessages, 1)
  assert.equal(parsed.sessions.find((s) => s.name === 'secret-chat')?.limited, true)

  const onceRun = spawnSync(process.execPath, [cliPath, 'monitor', '--once', '--no-quota'], {
    env: { ...env, COLUMNS: '110' },
    encoding: 'utf8',
  })
  assert.equal(onceRun.status, 0, onceRun.stderr)
  assert.match(onceRun.stdout, /mthop monitor/)
  assert.match(onceRun.stdout, /secret-chat/)
  assert.ok(!onceRun.stdout.includes('TOP_SECRET_LAST_TEXT'))
  assert.ok(!onceRun.stdout.includes('TOP_SECRET_MESSAGE_BODY'))
  for (const line of onceRun.stdout.trimEnd().split('\n')) {
    assert.equal(visibleWidth(line), 110, `expected COLUMNS=110 width for "${line}"`)
  }

  const onceNarrow = spawnSync(process.execPath, [cliPath, 'monitor', '--once', '--no-quota'], {
    env: { ...env, COLUMNS: '40' },
    encoding: 'utf8',
  })
  assert.equal(onceNarrow.status, 0, onceNarrow.stderr)
  for (const line of onceNarrow.stdout.trimEnd().split('\n')) {
    assert.equal(visibleWidth(line), 60, `expected clamped width 60 for "${line}"`)
  }

  const badFlag = spawnSync(process.execPath, [cliPath, 'monitor', '-w', 'invalid'], {
    env,
    encoding: 'utf8',
  })
  assert.equal(badFlag.status, 1)
  assert.match(badFlag.stderr, /--window/)
})
