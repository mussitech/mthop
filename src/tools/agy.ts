import { introduction } from '../prompts.ts'
import type { LaunchOptions } from './tool.ts'

/**
 * agy has no hook that wakes an idle session, but it starts a turn when a
 * background command ends. So the agent itself keeps `mthop listen` running.
 */
export function agyArgs(options: LaunchOptions): string[] {
  const listen = `To receive messages, run \`mthop listen\` as a background command now, and again each time it ends. It ends when messages arrive and prints them. Do not poll it or wait for it.`
  const task = options.prompt ?? 'Start it, then end your turn and wait for your user.'
  const prompt = `${introduction(options.name)}\n${listen}\n\n${task}`

  const args: string[] = []
  if (options.conversation) args.push('--conversation', options.conversation)
  if (options.agent) args.push('--agent', options.agent)
  if (options.dangerous) args.push('--dangerously-skip-permissions')
  args.push(...options.extraArgs, '--prompt-interactive', prompt)
  return args
}
