import { chmodSync, lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { introduction } from '../prompts.ts'
import { shellQuote } from '../text.ts'
import type { LaunchOptions } from './tool.ts'

const SHIM_HEADER = '#!/bin/sh\n# Managed by mthop'
const CMD_HEADER = '@echo off\r\nrem Managed by mthop'
const SHIM_PURPOSE = 'so agy sessions can run mthop with a minimal PATH.'
/**
 * What a batch file can hold between quotes: printable ASCII but `"`. cmd reads the file in the
 * code page of the console, so other characters could name another file.
 * shortcut: no shim for a path with such characters, such as an accented user name; write it
 * relative to `%~dp0` when someone needs that.
 */
const CMD_PATH = /^[ !#-~]+$/

/** The last words of what mthop itself says to agy, right before the task. */
export const AGY_LISTEN_END = 'Do not poll it or wait for it.'
const AGY_LISTEN = `To receive messages, run \`mthop listen\` as a background command now, and again each time it ends. It ends when messages arrive and prints them. ${AGY_LISTEN_END}`
/** The task when the user gave none. */
export const AGY_NO_TASK = 'Start it, then end your turn and wait for your user.'

/** Where agy keeps what was said in each conversation. */
export function agyBrainDir(): string {
  return process.env['MTHOP_AGY_BRAIN'] ?? join(homedir(), '.gemini', 'antigravity-cli', 'brain')
}

export interface AgyShimOptions {
  binDir?: string
  nodePath?: string
  cliPath?: string
}

interface Shim {
  file: string
  /** How a shim that mthop wrote begins. */
  header: string
  content: string
}

/**
 * Undefined when the paths cannot be written safely. On Windows, a batch file runs from both cmd
 * and PowerShell. cmd reads the arguments it is given again, so `&` or `%` in them may act there,
 * as with the scripts npm installs.
 *
 * shortcut: an unbalanced `"` in the arguments swallows the exit part of the line; revisit if mthop
 * can run on Windows without a batch file.
 */
function shimFor(nodePath: string, cliPath: string): Shim | undefined {
  if (process.platform !== 'win32') {
    const content = `${SHIM_HEADER} ${SHIM_PURPOSE}\nexec ${shellQuote(nodePath)} ${shellQuote(cliPath)} "$@"\n`
    return { file: 'mthop', header: SHIM_HEADER, content }
  }
  if (!CMD_PATH.test(nodePath) || !CMD_PATH.test(cliPath)) return undefined
  // Between quotes only `%` still acts, and doubled it is itself. `!` would with delayed expansion.
  const quoted = (path: string) => `"${path.replaceAll('%', '%%')}"`
  const lines = [
    `${CMD_HEADER} ${SHIM_PURPOSE}`,
    'setlocal DisableDelayedExpansion',
    // cmd reads a batch file by offset, and `listen` keeps this one open for hours: leaving on the
    // same line keeps a rewrite meanwhile from running its tail. `call` reads the exit code late.
    `${quoted(nodePath)} ${quoted(cliPath)} %* & call exit /b %%errorlevel%%`,
  ]
  return { file: 'mthop.cmd', header: CMD_HEADER, content: `${lines.join('\r\n')}\r\n` }
}

/**
 * Installs a shell shim in agy's bin directory so sessions with a minimal PATH
 * can run `mthop`. Leaves unmanaged files and missing directories untouched.
 */
export function ensureAgyShim(options: AgyShimOptions = {}): void {
  const binDir =
    options.binDir ??
    process.env['MTHOP_AGY_BIN'] ??
    join(homedir(), '.gemini', 'antigravity-cli', 'bin')
  const nodePath = options.nodePath ?? process.execPath
  const cliPath = options.cliPath ?? fileURLToPath(new URL('../cli.js', import.meta.url))
  try {
    if (!statSync(binDir, { throwIfNoEntry: false })?.isDirectory()) return
    const shim = shimFor(nodePath, cliPath)
    if (!shim) return
    const { file, header, content } = shim
    const target = join(binDir, file)
    const entry = lstatSync(target, { throwIfNoEntry: false })
    if (entry) {
      if (!entry.isFile()) return
      const existing = readFileSync(target, 'utf8')
      if (!existing.startsWith(header)) return
      // Windows has no executable bit to restore.
      const runs = process.platform === 'win32' || (entry.mode & 0o777) === 0o755
      if (existing === content && runs) return
    }
    writeFileSync(target, content, { mode: 0o755 })
    chmodSync(target, 0o755)
  } catch {
    // A read-only or unavailable bin directory must never stop `mthop run`.
  }
}

/**
 * agy has no hook that wakes an idle session, but it starts a turn when a
 * background command ends. So the agent itself keeps `mthop listen` running.
 */
export function agyArgs(options: LaunchOptions): string[] {
  const task = options.prompt ?? AGY_NO_TASK
  const prompt = `${introduction(options.name)}\n${AGY_LISTEN}\n\n${task}`

  const args: string[] = []
  if (options.conversation) args.push('--conversation', options.conversation)
  if (options.agent) args.push('--agent', options.agent)
  if (options.dangerous) args.push('--dangerously-skip-permissions')
  args.push(...options.extraArgs, '--prompt-interactive', prompt)
  return args
}
