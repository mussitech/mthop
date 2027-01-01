import { chmodSync, lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { introduction } from '../prompts.ts'
import { shellQuote } from '../text.ts'
import type { LaunchOptions } from './tool.ts'

const SHIM_HEADER = '#!/bin/sh\n# Managed by mthop'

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
    const target = join(binDir, 'mthop')
    const content = `${SHIM_HEADER} so agy sessions can run mthop with a minimal PATH.\nexec ${shellQuote(nodePath)} ${shellQuote(cliPath)} "$@"\n`
    const entry = lstatSync(target, { throwIfNoEntry: false })
    if (entry) {
      if (!entry.isFile()) return
      const existing = readFileSync(target, 'utf8')
      if (!existing.startsWith(SHIM_HEADER)) return
      if (existing === content && (entry.mode & 0o777) === 0o755) return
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
