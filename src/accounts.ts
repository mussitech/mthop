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

/** Only cmd.exe runs these, and it reads their arguments as commands. */
const SCRIPTS = ['.cmd', '.bat']

/** The endings of programs that start by themselves, in the order of PATHEXT. */
function programEndings(): string[] {
  if (process.platform !== 'win32') return ['']
  const listed = (process.env['PATHEXT'] ?? '').toLowerCase().split(';')
  const programs = listed.filter((ending) => ending === '.exe' || ending === '.com')
  return programs.length > 0 ? programs : ['.exe']
}

/**
 * The directories of PATH that name one place wherever mthop runs. On Windows that takes a drive
 * letter or a server: "\tools" is on whichever drive is current.
 */
function pathDirectories(path: string): string[] {
  if (process.platform !== 'win32') {
    return path.split(delimiter).filter((directory) => isAbsolute(directory))
  }
  // A quoted part of an entry may hold the ";" that otherwise ends one.
  return (path.match(/(?:"[^"]*"|[^;"])+/g) ?? [])
    .map((entry) => entry.replaceAll('"', ''))
    .filter((directory) => /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(directory))
}

/**
 * Where a tool is installed. Relative PATH entries are skipped: they would be looked up in
 * the project, which could then bring its own "claude". On Windows a program wins over a script
 * anywhere in PATH, and a script is returned only for `requireTool` to say why it cannot run.
 */
export function findTool(tool: Account['tool'], path: string): string | undefined {
  const windows = process.platform === 'win32'
  const directories = pathDirectories(path)
  const find = (endings: string[]) =>
    directories
      .flatMap((directory) => endings.map((ending) => join(directory, `${tool}${ending}`)))
      .find((file) => existsSync(file))
  return find(programEndings()) ?? (windows ? find(SCRIPTS) : undefined)
}

function isScript(file: string): boolean {
  return process.platform === 'win32' && SCRIPTS.some((end) => file.toLowerCase().endsWith(end))
}

/** Whether the tool is installed only as a script, which mthop does not run. */
export function isScriptOnly(tool: Account['tool']): boolean {
  const file = findTool(tool, process.env['PATH'] ?? '')
  return file !== undefined && isScript(file)
}

/** The same, for a tool that has to be there and that can be started. */
export function requireTool(tool: Account['tool']): string {
  const file = findTool(tool, process.env['PATH'] ?? '')
  if (!file) throw new UserError(`${tool} is not installed, or not in your PATH.`)
  if (isScript(file)) {
    throw new UserError(
      `${oneLine(file)} is a script that only cmd.exe runs, which could take parts of a prompt for commands. Install ${tool} as a program (${tool}.exe).`,
    )
  }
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
    `No account named "${oneLine(name)}". You have: ${known}. To add one: mthop add <name>`,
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
