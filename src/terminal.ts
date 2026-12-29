import { basename } from 'node:path'
import { oneLine } from './text.ts'

const PUSH_TITLE = '\u001b[22;0t'
const POP_TITLE = '\u001b[23;0t'

interface Output {
  isTTY?: boolean
  write(text: string): unknown
}

/**
 * Names the tab after an agy session, which agy does not do unless asked to. In Warp it also says
 * that agy is running: Warp reads that from the typed command, and here it is `mthop`. When
 * `currentName` is given, periodically re-applies the title so it survives agy overwriting it and
 * reflects live renames. Returns a cleanup function that stops the timer and, when `restore` is
 * true, gives the old title back.
 */
export function identifyAgy(
  name: string,
  cwd: string,
  out: Output = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
  currentName?: () => string,
  intervalMs = 2500,
): (restore?: boolean) => void {
  if (!out.isTTY) return () => undefined
  let lastKnown = oneLine(name)
  const writeTitle = (title: string) => {
    out.write(`\u001b]0;${title}\u0007`)
  }
  out.write(`${PUSH_TITLE}\u001b]0;${lastKnown}\u0007`)
  // Set by the Warp builds that read these events. Others would show the text as a notification.
  if (env['TERM_PROGRAM'] === 'WarpTerminal' && env['WARP_CLI_AGENT_PROTOCOL_VERSION']) {
    const event = {
      v: 1,
      agent: 'agy',
      event: 'session_start',
      cwd: oneLine(cwd),
      project: oneLine(basename(cwd)),
    }
    // A semicolon separates the parts of the sequence.
    const body = JSON.stringify(event).replaceAll(';', '\\u003b')
    out.write(`\u001b]777;notify;warp://cli-agent;${body}\u0007`)
  }
  let timer: NodeJS.Timeout | undefined
  if (currentName && intervalMs > 0) {
    timer = setInterval(() => {
      try {
        lastKnown = oneLine(currentName())
      } catch {
        // Keep the last known title across transient SQLite busy errors.
      }
      try {
        writeTitle(lastKnown)
      } catch {
        // Ignore transient terminal write errors while the session runs.
      }
    }, intervalMs)
    timer.unref()
  }
  let cleaned = false
  return (restore = true) => {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    if (cleaned) return
    cleaned = true
    if (restore) {
      try {
        out.write(POP_TITLE)
      } catch {
        // Ignore terminal write errors when shutting down.
      }
    }
  }
}
