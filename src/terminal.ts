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
 * that agy is running: Warp reads that from the typed command, and here it is `mthop`. Returns
 * what gives the old title back.
 */
export function identifyAgy(
  name: string,
  cwd: string,
  out: Output = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  if (!out.isTTY) return () => undefined
  out.write(`${PUSH_TITLE}\u001b]0;${oneLine(name)}\u0007`)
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
  return () => void out.write(POP_TITLE)
}
