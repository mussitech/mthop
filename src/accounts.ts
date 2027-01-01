import { existsSync, readdirSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { ConfiguredAccounts } from './config.ts'
import { UserError } from './errors.ts'
import { oneLine } from './text.ts'

export interface Account {
  name: string
  tool: 'claude' | 'agy'
  /** Undefined for the tool's default directory. */
  home: string | undefined
}

/** Whether Claude Code has used this directory as a config directory. */
export function isClaudeHome(directory: string): boolean {
  return existsSync(join(directory, '.claude.json'))
}

/**
 * Where a tool is installed. Relative PATH entries are skipped: they would be looked up in
 * the project, which could then bring its own "claude".
 */
export function findTool(tool: Account['tool'], path: string): string | undefined {
  return path
    .split(delimiter)
    .filter((directory) => isAbsolute(directory))
    .map((directory) => join(directory, tool))
    .find((file) => existsSync(file))
}

/** The same, for a tool that has to be there. */
export function requireTool(tool: Account['tool']): string {
  const file = findTool(tool, process.env['PATH'] ?? '')
  if (!file) throw new UserError(`${tool} is not installed, or not in your PATH.`)
  return file
}

/**
 * The accounts on this machine: the default one of each installed tool, every
 * `~/.claude-<name>` directory already in use, and those added with `mthop add`.
 */
export function findAccounts(
  userHome: string,
  path: string,
  configured: ConfiguredAccounts,
): Account[] {
  const claudeHomes = new Map<string, string>()
  for (const entry of readdirSync(userHome)) {
    const home = join(userHome, entry)
    if (entry.startsWith('.claude-') && isClaudeHome(home)) claudeHomes.set(entry.slice(1), home)
  }
  for (const [name, home] of Object.entries(configured)) claudeHomes.set(name, home)

  const accounts: Account[] = [...claudeHomes]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, home]) => ({ name, tool: 'claude', home }))
  if (findTool('claude', path)) {
    accounts.unshift({ name: 'claude', tool: 'claude', home: undefined })
  }
  if (findTool('agy', path)) accounts.push({ name: 'agy', tool: 'agy', home: undefined })
  return accounts
}

/** Accepts the full name or, for `claude-work`, just `work`. */
export function pickAccount(accounts: Account[], name: string): Account {
  const account =
    accounts.find((candidate) => candidate.name === name) ??
    accounts.find((candidate) => candidate.name === `claude-${name}`)
  if (account) return account
  const known = accounts.map((candidate) => oneLine(candidate.name)).join(', ') || 'none'
  throw new UserError(
    `No account named "${name}". You have: ${known}. To add one: mthop add <name>`,
  )
}

/** The environment that makes a tool use this account. */
export function accountEnvironment({ tool, home }: Account): NodeJS.ProcessEnv {
  if (tool !== 'claude') return process.env
  // Even naming the default directory changes where Claude Code looks for its state file, so
  // the default account needs the variable unset. It may be inherited from another session.
  const environment = { ...process.env }
  if (home) environment['CLAUDE_CONFIG_DIR'] = home
  else delete environment['CLAUDE_CONFIG_DIR']
  return environment
}
