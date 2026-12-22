import { uptime } from 'node:os'

/**
 * Whether a process with this pid exists. EPERM counts as existing: that is the answer inside a
 * sandbox, such as the one agy runs commands in, for every process outside it.
 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

/** Whether the machine restarted after this time, so that every pid noted before is stale. */
export function restartedSince(time: number): boolean {
  const toleranceMs = 60_000
  return time < Date.now() - uptime() * 1000 - toleranceMs
}
