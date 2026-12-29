import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { type Account, accountEnvironment, requireTool } from './accounts.ts'
import { oneLine } from './text.ts'

/** How much of one plan limit is left. */
export interface Limit {
  window: '5h' | 'week'
  percentLeft: number
  /** When it is full again, in the words of the tool. Empty when it did not say. */
  resets: string
}

/** Limits that count together. A tool can have several groups, for example one per model family. */
export interface UsageGroup {
  /** Empty when the tool has only one. */
  name: string
  limits: Limit[]
}

const TIMEOUT_MS = 30_000

// Both are the tools' own commands. They start no model turn, and mthop sees no credentials.
// Safe mode keeps the user's hooks and plugins from running just for this.
const COMMANDS = {
  claude: ['--print', '/usage', '--safe-mode', '--no-session-persistence'],
  agy: ['usage', '--json'],
}
const PARSERS = { claude: parseClaudeUsage, agy: parseAgyUsage }

/** Asks the tool how much of the account's plan is left. Undefined when it does not say. */
export function readUsage(
  account: Account,
  signal?: AbortSignal,
): Promise<UsageGroup[] | undefined> {
  return new Promise((done) => {
    if (signal?.aborted) {
      done(undefined)
      return
    }
    const options = {
      env: accountEnvironment(account),
      cwd: homedir(),
      timeout: TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    }
    const child = execFile(
      requireTool(account.tool),
      COMMANDS[account.tool],
      options,
      (error, output) => {
        const groups = error ? [] : PARSERS[account.tool](output)
        done(groups.some((group) => group.limits.length > 0) ? groups : undefined)
      },
    )
    child.stdin?.end()
  })
}

/** Reads lines such as "Current week (all models): 47% used · day 4 of 7 · resets Dec 26 at 2pm". */
export function parseClaudeUsage(output: string): UsageGroup[] {
  const limits: Limit[] = []
  for (const line of output.split('\n')) {
    const match = /^Current (session|week \(all models\)): (\d+)% used(?:.*? resets (.+))?/.exec(
      line,
    )
    if (!match) continue
    limits.push({
      window: match[1] === 'session' ? '5h' : 'week',
      percentLeft: Math.max(0, 100 - Number(match[2])),
      resets: oneLine(match[3] ?? ''),
    })
  }
  return [{ name: '', limits }]
}

export function parseAgyUsage(output: string): UsageGroup[] {
  let report: unknown
  try {
    report = JSON.parse(output)
  } catch {
    return []
  }
  return list(member(member(member(report, 'command'), 'data'), 'groups')).map((group) => ({
    name: oneLine(string(member(group, 'name'))),
    limits: list(member(group, 'buckets')).flatMap((bucket) => {
      const window = member(bucket, 'window')
      const left = member(bucket, 'remaining_fraction')
      if ((window !== '5h' && window !== 'weekly') || typeof left !== 'number') return []
      const time = new Date(string(member(bucket, 'reset_time')))
      return {
        window: window === '5h' ? '5h' : 'week',
        percentLeft: Math.round(left * 100),
        resets: Number.isNaN(time.getTime()) ? '' : formatTime(time),
      }
    }),
  }))
}

function formatTime(time: Date): string {
  return time.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function member(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || !value) return undefined
  return Object.entries(value).find(([name]) => name === key)?.[1]
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
