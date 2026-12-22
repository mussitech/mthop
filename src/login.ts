import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Account, accountEnvironment, isClaudeHome, requireTool } from './accounts.ts'
import type { ConfiguredAccounts } from './config.ts'
import { UserError } from './errors.ts'
import { oneLine } from './text.ts'

const COMMANDS = {
  claude: { login: ['auth', 'login'], status: ['auth', 'status'] },
  agy: { login: ['login'], status: ['login', '--status'] },
}

/** Asks the tool itself. Only its exit code is used, so no account details are read. */
export function isSignedIn(account: Account): Promise<boolean> {
  return new Promise((done) => {
    const options = { env: accountEnvironment(account), timeout: 10_000 }
    execFile(requireTool(account.tool), COMMANDS[account.tool].status, options, (error) => {
      done(!error)
    })
  })
}

/** Runs the tool's own sign-in in this terminal, and returns whether it worked. */
export async function login(account: Account): Promise<boolean> {
  const { error } = spawnSync(requireTool(account.tool), COMMANDS[account.tool].login, {
    env: accountEnvironment(account),
    stdio: 'inherit',
  })
  if (error) throw new UserError(`Could not start ${account.tool}: ${error.message}`)
  return await isSignedIn(account)
}

/** Creates the config directory of a new Claude account, or accepts one already in use. */
export function prepareAccount(
  shortName: string,
  directory: string | undefined,
  userHome: string,
  configured: ConfiguredAccounts,
): Account & { home: string } {
  if (shortName === 'claude' || shortName === 'agy') {
    throw new UserError(`"${shortName}" is always there. To sign in: mthop login ${shortName}`)
  }
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(shortName)) {
    throw new UserError('An account name takes up to 32 lowercase letters, digits or "-".')
  }
  const name = shortName.startsWith('claude-') ? shortName : `claude-${shortName}`
  const existing = configured[name]
  const home = directory ? resolve(directory) : (existing ?? join(userHome, `.${name}`))
  if (existing && existing !== home) {
    throw new UserError(`"${name}" already uses ${existing}. Choose another name.`)
  }
  const reserved = [userHome, join(userHome, '.claude')].filter((path) => existsSync(path))
  if (existsSync(home) && reserved.map((path) => realpathSync(path)).includes(realpathSync(home))) {
    throw new UserError('That directory belongs to the default account. Choose another --dir.')
  }
  if (!existing && existsSync(home) && !isClaudeHome(home) && readdirSync(home).length > 0) {
    throw new UserError(`${oneLine(home)} belongs to something else. Choose another name or --dir.`)
  }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { name, tool: 'claude', home }
}
