import { type Account, pickAccount } from './accounts.ts'
import type { Bus } from './bus.ts'
import type { Config } from './config.ts'
import { UserError } from './errors.ts'
import { type KeyboardInput, pick } from './picker.ts'
import { oneLine } from './text.ts'

/** Allows sessions of one account to be offered others. No targets turns it off. */
export function setHandoff(
  config: Config,
  accounts: Account[],
  from: string,
  targets: string[],
): Config {
  const source = pickAccount(accounts, from)
  const names = targets.map((target) => {
    const account = pickAccount(accounts, target)
    if (account.name === source.name) throw new UserError('Choose a different account.')
    if (source.tool !== 'claude' || account.tool !== 'claude') {
      throw new UserError('A handoff works between Claude accounts only.')
    }
    return account.name
  })
  const others = Object.entries(config.handoff).filter(([name]) => name !== source.name)
  const own = names.length > 0 ? { [source.name]: [...new Set(names)] } : {}
  return { ...config, handoff: { ...Object.fromEntries(others), ...own } }
}

/**
 * After a session closed: when it had stopped at a limit, asks the user whether to continue on an
 * account they allowed for it. The terminal is opened only for that: once its window is closed,
 * opening it blocks the process for good. Resolves with that account, or undefined to leave it.
 */
export async function offerHandoff(
  bus: Bus,
  name: string,
  handoff: Config['handoff'],
  openTerminal: () => { input: KeyboardInput; output: NodeJS.WritableStream } | undefined,
): Promise<string | undefined> {
  const { account, conversation, limit } = bus.session(name)
  if (limit === null || conversation === null) return undefined
  const title = `"${name}" stopped at a limit of ${oneLine(account)}: ${limit}`
  const targets = handoff[account] ?? []
  const terminal = targets.length > 0 ? openTerminal() : undefined
  if (!terminal) {
    process.stderr.write(`mthop: ${title}\nTo reopen it later: mthop resume ${name}\n`)
    return undefined
  }
  const rows = targets.map(
    (target) => `Continue on ${oneLine(target)}, which receives its whole history`,
  )
  const choice = await pick(terminal.input, terminal.output, [title], [...rows, 'Not now'])
  return choice === undefined ? undefined : targets[choice]
}
