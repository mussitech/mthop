import { fileURLToPath } from 'node:url'
import { UserError } from '../errors.ts'
import { introduction } from '../prompts.ts'
import type { UserHooks } from './claude-hooks.ts'
import type { LaunchOptions } from './tool.ts'

const RESERVED_FLAGS = ['--settings', '--append-system-prompt']
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60

/** What each of mthop's hooks runs. */
export function ownCommand(): { command: string; args: string[] } {
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url))
  return { command: process.execPath, args: [cli, 'hook'] }
}

/**
 * A background hook waits for messages and exits with code 2, which makes Claude
 * Code start a turn even when the session is idle. It is armed at the start and
 * again after each turn. Others note when a limit stopped the session, and when `/rename` gave it
 * another name. See https://code.claude.com/docs/en/hooks
 */
function wakeHooks(): Record<string, object[]> {
  const hook = { type: 'command', ...ownCommand() }
  const waiting = [{ hooks: [{ ...hook, asyncRewake: true, timeout: ONE_YEAR_SECONDS }] }]
  return {
    SessionStart: waiting,
    Stop: waiting,
    UserPromptSubmit: [{ hooks: [hook] }],
    StopFailure: [{ matcher: 'rate_limit', hooks: [hook] }],
  }
}

/** mthop's settings with the user's hooks added to each event, after mthop's own. */
export function mergedSettings(added: UserHooks): string {
  const events = new Map(Object.entries(wakeHooks()))
  for (const [event, groups] of added) events.set(event, [...(events.get(event) ?? []), ...groups])
  return JSON.stringify({ hooks: Object.fromEntries(events) })
}

export function claudeArgs(options: LaunchOptions): string[] {
  // The flag alone is repeated in the error: its value may hold a secret.
  const conflict = RESERVED_FLAGS.find((flag) =>
    options.extraArgs.some((arg) => arg === flag || arg.startsWith(`${flag}=`)),
  )
  if (conflict) {
    const instead =
      conflict === '--settings'
        ? ' To add hooks of your own: --merge-settings <file>, before the "--".'
        : ''
    throw new UserError(`mthop sets ${conflict} itself, so it cannot be passed on.${instead}`)
  }

  const args = ['--name', options.name, '--append-system-prompt', introduction(options.name)]
  args.push('--settings', options.settingsFile ?? JSON.stringify({ hooks: wakeHooks() }))
  if (options.conversation) args.push('--resume', options.conversation)
  if (options.agent) args.push('--agent', options.agent)
  if (options.dangerous) args.push('--dangerously-skip-permissions')
  args.push(...options.extraArgs)
  if (options.prompt) args.push('--', options.prompt)
  return args
}
