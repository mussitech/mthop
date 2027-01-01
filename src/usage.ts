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
  /** The same in epoch milliseconds. Null when the tool did not say it unambiguously. */
  resetsAt: number | null
}

/** Limits that count together. A tool can have several groups, for example one per model family. */
export interface UsageGroup {
  /** Empty when the tool has only one. */
  name: string
  limits: Limit[]
}

const TIMEOUT_MS = 30_000
/** The longest text of a tool that is kept, for the words of a reset and the name of a group. */
const TEXT_LENGTH = 100
/** A time that names its own zone. Any other would be read in the zone of this machine. */
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/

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
      // A tool may ignore SIGTERM, and the limit has to hold.
      killSignal: 'SIGKILL' as const,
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
export function parseClaudeUsage(output: string, now = Date.now()): UsageGroup[] {
  const limits: Limit[] = []
  for (const line of output.split('\n')) {
    const match = /^Current (session|week \(all models\)): (\d+)% used(?:.*? resets (.+))?/.exec(
      line,
    )
    if (!match) continue
    const window = match[1] === 'session' ? '5h' : 'week'
    // Only the first of each, so that an output with many lines costs nothing.
    if (limits.some((limit) => limit.window === window)) continue
    const resets = short(match[3] ?? '')
    limits.push({
      window,
      percentLeft: Math.max(0, 100 - Number(match[2])),
      resets,
      resetsAt: resetTime(resets, window, now),
    })
  }
  return [{ name: '', limits }]
}

/** Such as "4pm", "Dec 26 at 2:30pm" or "Jan 2, 9am (Asia/Dubai)". */
const RESET =
  /^(?:([A-Z][a-z]{2}) (\d{1,2})(?: at|,) )?(1[0-2]|[1-9])(?::([0-5]\d))?(am|pm)(?: \(([\w+/-]+)\))?$/
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
/** How far ahead each limit can be full again. */
const AHEAD_MS = { '5h': 5 * 60 * MINUTE_MS, week: 7 * DAY_MS }

/**
 * The one moment that the words can mean: in their time zone, or else in that of this machine, and
 * no further ahead than the limit lasts. Claude Code leaves the date out only within a day, and
 * never says the year. Null when no moment or more than one fits.
 */
function resetTime(words: string, window: Limit['window'], now: number): number | null {
  const match = RESET.exec(words)
  if (!match) return null
  const [, month, day, hour, minute, half, zone] = match
  const clock = zoneClock(zone)
  if (!clock) return null
  const hours = (Number(hour) % 12) + (half === 'pm' ? 12 : 0)
  const at = (year: number, monthIndex: number, date: number) =>
    Date.UTC(year, monthIndex, date, hours, Number(minute ?? 0))
  const today = new Date(clock(now))
  const year = today.getUTCFullYear()
  // Each is what a clock of that zone would show, written as if it were UTC.
  const walls = month
    ? [year - 1, year, year + 1]
        .map((candidate) => at(candidate, MONTHS.indexOf(month), Number(day)))
        // A day that the month does not have would roll over into the next one.
        .filter((wall) => MONTHS.includes(month) && new Date(wall).getUTCDate() === Number(day))
    : [-1, 0, 1].map((shift) => at(year, today.getUTCMonth(), today.getUTCDate() + shift))
  const ahead = month ? AHEAD_MS[window] : Math.min(AHEAD_MS[window], DAY_MS)
  const moments = walls
    .flatMap((wall) => {
      // The offsets on both sides of a clock change. A skipped time fits neither, a repeated both.
      const found = [wall - DAY_MS, wall + DAY_MS].map((near) => wall - (clock(near) - near))
      return [...new Set(found)].filter((moment) => clock(moment) === wall)
    })
    // The words drop the seconds, so a minute of slack on each side.
    .filter((moment) => moment >= now - MINUTE_MS && moment <= now + ahead + MINUTE_MS)
  const [only, ...others] = moments
  return only !== undefined && others.length === 0 ? only : null
}

/** What a clock of the zone shows at a moment, to the minute. Undefined for an unknown zone. */
function zoneClock(timeZone: string | undefined): ((moment: number) => number) | undefined {
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat('en-US', {
      ...(timeZone ? { timeZone } : {}),
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    })
  } catch {
    return undefined
  }
  return (moment) => {
    const parts = format.formatToParts(moment)
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((candidate) => candidate.type === type)?.value)
    return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'))
  }
}

export function parseAgyUsage(output: string): UsageGroup[] {
  let report: unknown
  try {
    report = JSON.parse(output)
  } catch {
    return []
  }
  return list(member(member(member(report, 'command'), 'data'), 'groups')).map((group) => ({
    name: short(string(member(group, 'name'))),
    limits: list(member(group, 'buckets')).flatMap((bucket) => {
      const window = member(bucket, 'window')
      const left = member(bucket, 'remaining_fraction')
      if ((window !== '5h' && window !== 'weekly') || typeof left !== 'number') return []
      const words = string(member(bucket, 'reset_time'))
      const time = new Date(words)
      const known = !Number.isNaN(time.getTime())
      // A day that the month does not have would roll over into the next one.
      const day = words.slice(0, 10)
      const exact = known && ZONED_TIME.test(words) && new Date(day).toISOString().startsWith(day)
      return {
        window: window === '5h' ? '5h' : 'week',
        percentLeft: Math.round(left * 100),
        resets: known ? formatTime(time) : '',
        resetsAt: exact ? time.getTime() : null,
      }
    }),
  }))
}

function short(text: string): string {
  return oneLine(text).slice(0, TEXT_LENGTH)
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
