import { fileURLToPath } from 'node:url'
import { UserError } from '../errors.ts'
import { introduction } from '../prompts.ts'
import type { LaunchOptions } from './tool.ts'

const RESERVED_FLAGS = ['--settings', '--append-system-prompt']
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60

/**
 * A background hook waits for messages and exits with code 2, which makes Claude
 * Code start a turn even when the session is idle. It is armed at the start and
 * again after each turn. Others note when a limit stopped the session, and when `/rename` gave it
 * another name. See https://code.claude.com/docs/en/hooks
 */
function wakeHooks(): object {
  const hook = {
    type: 'command',
    command: process.execPath,
    args: [fileURLToPath(new URL('../cli.js', import.meta.url)), 'hook'],
  }
  const waiting = [{ hooks: [{ ...hook, asyncRewake: true, timeout: ONE_YEAR_SECONDS }] }]
  return {
    SessionStart: waiting,
    Stop: waiting,
    UserPromptSubmit: [{ hooks: [hook] }],
    StopFailure: [{ matcher: 'rate_limit', hooks: [hook] }],
  }
}

export function claudeArgs(options: LaunchOptions): string[] {
  const conflict = options.extraArgs.find((arg) =>
    RESERVED_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
  )
  if (conflict) throw new UserError(`mthop sets ${conflict} itself, so it cannot be passed on.`)

  const args = ['--name', options.name, '--append-system-prompt', introduction(options.name)]
  args.push('--settings', JSON.stringify({ hooks: wakeHooks() }))
  if (options.conversation) args.push('--resume', options.conversation)
  if (options.agent) args.push('--agent', options.agent)
  if (options.dangerous) args.push('--dangerously-skip-permissions')
  args.push(...options.extraArgs)
  if (options.prompt) args.push('--', options.prompt)
  return args
}
