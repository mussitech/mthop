import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { constants, homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { type Account, accountEnvironment, pickAccount, requireTool } from './accounts.ts'
import { type Bus, type Session, toName } from './bus.ts'
import { UserError } from './errors.ts'
import { agyArgs, ensureAgyShim } from './tools/agy.ts'
import { claudeArgs } from './tools/claude.ts'
import type { LaunchOptions } from './tools/tool.ts'
import { oneLine } from './text.ts'
import { copyTranscript } from './transcript.ts'

const STOP_SIGNALS = ['SIGTERM', 'SIGHUP'] as const
const ARGS = { claude: claudeArgs, agy: agyArgs }

/** Variables that make Claude Code use one credential whatever the account. */
const SHARED_CREDENTIALS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']

type SharedOptions = Pick<LaunchOptions, 'dangerous' | 'prompt' | 'extraArgs'>

export interface RunOptions extends SharedOptions {
  account: Account
  project: string
  name: string | undefined
  agent: string | undefined
  /** Start over under a name that has a saved conversation. */
  replace: boolean
}

function resolveProject(project: string): string {
  const directory = resolve(project)
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UserError(`No such project directory: ${oneLine(directory)}`)
  }
  return realpathSync(directory)
}

/** `<project>-<account>`, with a number when that name is already taken. */
export function defaultName(bus: Bus, directory: string, account: string): string {
  const base = toName(`${basename(directory)}-${account}`, 60)
  let name = base
  for (let count = 2; bus.isOnline(name) || bus.hasConversation(name); count++)
    name = `${base}-${count}`
  return name
}

/** A session that has closed. */
export interface Ended {
  name: string
  exitCode: number
  /** The launcher was told to stop, for example because the terminal closed. */
  killed: boolean
}

/** Starts a new conversation in this terminal and resolves when it closes. */
export async function run(bus: Bus, options: RunOptions): Promise<Ended> {
  const { account, agent = null } = options
  const cwd = resolveProject(options.project)
  const name = options.name ?? defaultName(bus, cwd, account.name)
  if (!options.replace && !bus.isOnline(name) && bus.hasConversation(name)) {
    throw new UserError(
      `"${name}" already has a conversation. To reopen it: mthop resume ${name}. To start over: add --new.`,
    )
  }
  const session = { name, account: account.name, cwd, pid: process.pid, agent }
  const fresh = { ...session, conversation: null, transcript: null, limit: null }
  return await start(bus, fresh, account, options)
}

/** Continues a session's last conversation, on the same account or on another of the same tool. */
export async function resume(
  bus: Bus,
  name: string,
  accounts: Account[],
  accountName: string | undefined,
  options: SharedOptions,
): Promise<Ended> {
  const session = bus.session(name)
  if (bus.isOnline(name)) throw new UserError(`"${name}" is still running. Close it first.`)
  if (!session.conversation) throw new UserError(`"${name}" has no saved conversation.`)
  const previous = pickAccount(accounts, session.account)
  const account = accountName ? pickAccount(accounts, accountName) : previous
  if (account.tool !== previous.tool) {
    throw new UserError(
      `"${name}" is a ${previous.tool} conversation, which ${account.tool} cannot open.`,
    )
  }
  const switched = session.transcript !== null && account.name !== previous.name
  if (session.transcript && switched) {
    copyTranscript(session.transcript, claudeHome(previous), claudeHome(account))
  }
  const next = { ...session, cwd: resolveProject(session.cwd), account: account.name }
  const env = switched ? { MTHOP_COPIED_CONVERSATION: session.conversation } : {}
  return await start(bus, { ...next, pid: process.pid }, account, options, env)
}

function claudeHome(account: Account): string {
  return account.home ?? join(homedir(), '.claude')
}

async function start(
  bus: Bus,
  session: Session,
  account: Account,
  options: SharedOptions,
  env: Record<string, string> = {},
): Promise<Ended> {
  const command = requireTool(account.tool)
  if (account.tool === 'agy') ensureAgyShim()
  const args = ARGS[account.tool]({
    ...options,
    name: session.name,
    agent: session.agent ?? undefined,
    conversation: session.conversation ?? undefined,
  })
  warnAboutSharedCredentials(account)
  bus.register(session)
  const result = await runInTerminal(command, args, session.cwd, {
    ...accountEnvironment(account),
    ...env,
    MTHOP_SESSION: session.name,
    MTHOP_LAUNCHER: String(session.pid),
  })
  const name = bus.running(session.name, session.pid)?.name ?? session.name
  bus.end(name, session.pid)
  return { name, ...result }
}

function warnAboutSharedCredentials(account: Account): void {
  const present = SHARED_CREDENTIALS.filter((name) => process.env[name])
  if (account.tool !== 'claude' || present.length === 0) return
  process.stderr.write(
    `mthop: ${present.join(' and ')} is set, so Claude Code may use it instead of the ${account.name} login.\n`,
  )
}

function runInTerminal(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Omit<Ended, 'name'>> {
  const child = spawn(command, args, { cwd, env, stdio: 'inherit' })
  // Ctrl+C reaches the agent through the terminal; the launcher must outlive it.
  const ignore = () => undefined
  let killed = false
  const stop = (signal: NodeJS.Signals) => {
    killed = true
    child.kill(signal)
  }
  process.on('SIGINT', ignore)
  for (const signal of STOP_SIGNALS) process.on(signal, stop)

  return new Promise((done, fail) => {
    child.on('error', (error) => {
      fail(new UserError(`Could not start ${command}: ${error.message}`))
    })
    child.on('exit', (code, signal) => {
      process.off('SIGINT', ignore)
      for (const stopSignal of STOP_SIGNALS) process.off(stopSignal, stop)
      done({ exitCode: code ?? 128 + (signal ? constants.signals[signal] : 0), killed })
    })
  })
}
