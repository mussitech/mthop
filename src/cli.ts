#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { text as readAll } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  type Account,
  findAccounts,
  findTool,
  isClaudeHome,
  isScriptOnly,
  pickAccount,
  requireTool,
} from './accounts.ts'
import {
  assertValidName,
  awaitsReply,
  Bus,
  EVERYONE,
  type Letter,
  type Message,
  TERMINAL,
  toName,
  USER,
} from './bus.ts'
import { readConfig, writeConfig } from './config.ts'
import { ring } from './doorbell.ts'
import { UserError } from './errors.ts'
import { offerHandoff, setHandoff } from './handoff.ts'
import { listen } from './listen.ts'
import { isSignedIn, login, prepareAccount } from './login.ts'
import { MonitorCollector } from './monitor/collector.ts'
import { renderOnce } from './monitor/render.ts'
import { runMonitorTui } from './monitor/tui.ts'
import type { FilterMode, SortKey, TimeWindow } from './monitor/types.ts'
import { pick } from './picker.ts'
import { DataFolder } from './private.ts'
import { render } from './prompts.ts'
import {
  closedSession,
  type Ended,
  needsBrief,
  providerOf,
  resumableCheck,
  resume,
  resumeFromBrief,
  run,
  type SharedOptions,
} from './run.ts'
import { readUserHooks, type UserHooks } from './tools/claude-hooks.ts'
import { clipLine, oneLine, plainWord, safeJson, visible } from './text.ts'
import { runUpdate } from './update.ts'
import { type Limit, readUsage, type UsageGroup } from './usage.ts'

// On Windows a text passed as an argument could run as a command, so only stdin is shown.
const TEXT = process.platform === 'win32' ? '-' : '<text>'

const HELP = `mthop - let the coding agents on this machine message each other

Start here:
  mthop accounts                 See your accounts and whether they are signed in
  mthop add <name>               Add an account: creates its profile and signs you in
  mthop run <account>            Start a session
  mthop resume                   Reopen a session of this folder

Accounts:
  mthop accounts                 List them
  mthop add <name> [--dir <path>]  Add a Claude account (default: ~/.claude-<name>)
  mthop login <account>          Sign in again
  mthop usage [--json]           See how much of each plan is left
  mthop handoff                  Show what is offered when a session stops at a limit
  mthop handoff <account> <other>...  Offer these accounts (off by default)
  mthop handoff <account> --off  Stop offering

Sessions:
  mthop run <account> [options] [prompt] [-- <tool arguments>]
  mthop resume                   Choose a session of this folder and reopen it
  mthop resume <session> [options] [prompt] [-- <tool arguments>]
  mthop resume --session <session> [options] [prompt] [--prompt=<text>] [-- <tool arguments>]
  mthop rename <session> <name>  Rename a session (in an open Claude Code one: /rename)
  mthop peers [--json]           List them, open or closed
  mthop monitor [--once] [--json] [-w 15m|1h|today|session] [-s burn|context|idle|ram|name] [-f all|active|alerts] [--interval <sec>] [--no-quota]
  mthop update [--check]         Check npm for a newer version and install it
                                 (on Windows, it names the npm command)
  mthop forget <session>...      Remove closed sessions from the list
  mthop forget --older <days> [--yes]  Remove those not used for that long
  mthop forget --unused-since <ms> -- <session>...  Remove them unless one was used since

Messages:
  mthop send <session> ${TEXT.padEnd(6)}    Send a message
  mthop ask <session> ${TEXT.padEnd(6)}     Send a message that needs a reply (for agents)
  mthop reply <id> ${TEXT.padEnd(6)}        Answer a message (for agents)
  mthop asks [--json]            List questions still waiting for a reply
  mthop close [--json] <id>...   Stop waiting for a reply (a late one still arrives)
  mthop listen                   Wait for messages (for agents)
  mthop log [-l <count>] [--json]  Show recent messages (default: 20)

Your mailbox, ${USER} (these are refused inside a session):
  mthop user send <session> ${TEXT.padEnd(6)} [--json]  Send as ${USER}
  mthop user ask <session> ${TEXT.padEnd(6)} [--json] [--within <minutes>]  Ask as ${USER}
  mthop user reply <id> ${TEXT.padEnd(6)} [--json]      Answer a message sent to ${USER}
  mthop user inbox [--json] [--peek]         Show new messages and mark them read (--peek: do not)
  mthop user inbox --unanswered [--json]     Show questions you have not answered, read or not
  mthop user inbox --read <ids> [--json]     Mark these as read, such as "3,4", and show no message

A <session> of "all" is every other open session. A ${TEXT === '-' ? 'text' : TEXT} of "-" is read from stdin.

In a session, "asks" and "close" cover only what it asked. In a terminal, they cover all, and
a session that asked is told what was closed. Closing does not withdraw a question.

Options for run:
  -a, --agent <name>     Agent to start with, from your project or your tool's settings
  -p, --project <path>   Project directory (default: the current one)
  -n, --name <name>      Session name on the bus (default: <project>-<account>)
      --new              Start over under a name that has a conversation
      --dangerous        Skip the tool's permission prompts
      --merge-settings <file>  Add the Claude Code hooks of this file to mthop's. They run
                         commands as you, and mthop does not check them

Options for resume:
      --session <name>   Name the session here, so that no word is taken as its name
      --prompt <text>    The prompt, instead of words. Programs: give --session=<name> and
                         --prompt=<text> as one argument each, so that neither is read as an option
      --on <account>     Continue on another account. Between Claude Code and agy, asks first
                         and starts a new conversation with a brief of the old one
      --all              Choose among the sessions of every folder
      --dangerous        Skip the tool's permission prompts
      --merge-settings <file>  As for run. It is not saved: give it at every resume

Options for forget:
      --older <days>     Every closed session whose last recorded use (start, finished turn or
                         close) is older than that. A killed launcher records no close
      --yes              Do not ask first (needed with --older without a terminal)

Forgetting removes only mthop's record: the conversation files of each tool stay. Messages
waiting for the session are dropped.

Options for ask:
      --within <minutes> When to be told that no reply came (default: 15)

Options for monitor:
      --once             Render one snapshot and exit
      --json             Print one JSON snapshot without message bodies
  -w, --window <win>     Burn window: 15m, 1h, today or session (default: 1h)
  -s, --sort <key>       Sort by: burn, context, idle, ram or name (default: burn)
  -f, --filter <mode>    Filter: all, active or alerts (default: all)
      --interval <sec>   Refresh interval in seconds (default: 2)
      --no-quota         Skip account plan quota polling

  -h, --help             Show this help
  -v, --version          Show the version
`

const HOOK_WAKE_EXIT_CODE = 2
const CANCELLED_EXIT_CODE = 130
const USER_COMMANDS = [
  'run',
  'resume',
  'add',
  'login',
  'handoff',
  'rename',
  'forget',
  'update',
  'user',
]

function print(line: string): void {
  process.stdout.write(`${line}\n`)
}

/**
 * Every cell is made safe for the terminal here, and kept on one line. Spaces stay as they are,
 * because a cell can hold a command with a quoted name.
 */
function table(cells: string[][]): string {
  const rows = cells.map((row) => row.map((cell) => visible(cell).replace(/[\n\t]/g, ' ')))
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  )
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
}

let resolved: DataFolder | undefined

/**
 * Resolved once in each process. A session that is started gets the result as MTHOP_HOME, so that
 * what runs in it reaches the same folder.
 */
function dataFolder(): DataFolder {
  return (resolved ??= DataFolder.resolve(process.env['MTHOP_HOME'] ?? join(homedir(), '.mthop')))
}

function openBus(): Bus {
  return new Bus(dataFolder())
}

function resolveCwd(): string {
  try {
    return realpathSync(process.cwd())
  } catch {
    return process.cwd()
  }
}

/** The session this process belongs to, under its current name. Undefined outside a session. */
function currentSession(bus: Bus): string | undefined {
  const name = process.env['MTHOP_SESSION']
  // It is no session: what has it set must not post as the user.
  if (name === USER) throw new UserError(`MTHOP_SESSION cannot be ${USER}.`)
  if (name) {
    const launcher = process.env['MTHOP_LAUNCHER']
    if (launcher === undefined) return name
    return bus.running(name, Number(launcher))?.name ?? name
  }
  const conversation = process.env['ANTIGRAVITY_CONVERSATION_ID']
  if (!conversation) return undefined
  const matched =
    bus.findRunningByConversation(conversation) ?? bus.findUniqueRunningUnboundByCwd(resolveCwd())
  return matched?.name
}

function ownSession(bus: Bus): string {
  const name = currentSession(bus)
  if (!name) throw new UserError('This only works inside a session started with "mthop run".')
  const conversation = process.env['ANTIGRAVITY_CONVERSATION_ID']
  if (!process.env['MTHOP_SESSION'] && conversation && bus.session(name).conversation === null) {
    recordAgyConversation(bus, name, conversation)
  }
  return name
}

/**
 * Only while the launcher that is running the session still has it: once it has closed, the name may
 * hold its earlier conversation again, of Claude Code.
 */
function recordAgyConversation(bus: Bus, name: string, conversation: string): void {
  const launcher = process.env['MTHOP_LAUNCHER']
  const pid = launcher === undefined ? bus.session(name).pid : Number(launcher)
  // A closed session has pid 0.
  if (pid > 0) bus.recordConversation(name, conversation, null, undefined, pid)
}

/** Whether this process belongs to an earlier start of the session, which outlived its launcher. */
function isLeftover(bus: Bus, name: string): boolean {
  const launcher = process.env['MTHOP_LAUNCHER']
  return launcher !== undefined && bus.session(name).pid !== Number(launcher)
}

/** Whether mthop or agy marked this process as an agent's. */
function isInsideSession(): boolean {
  return Boolean(process.env['MTHOP_SESSION'] || process.env['ANTIGRAVITY_CONVERSATION_ID'])
}

/**
 * Starting sessions and signing in are for the user. An agent that a message tricked must not
 * get a new agent with fewer limits this way. Nor may it delete what the bus has on a session.
 */
function refuseInsideSession(command: string): void {
  if (isInsideSession()) {
    throw new UserError(`"mthop ${command}" is for the user, in a terminal outside a session.`)
  }
}

function accounts() {
  return findAccounts(homedir(), process.env['PATH'] ?? '', readConfig(dataFolder()).accounts)
}

/** The hooks of `--merge-settings`, read before anything starts. */
function userHooks(path: string | undefined): UserHooks | undefined {
  return path === undefined ? undefined : readUserHooks(path)
}

/** Only Claude Code takes hooks, so they are not silently left out for another tool. */
function requireHooksSupport(account: Account, hooks: UserHooks | undefined): void {
  if (hooks && account.tool !== 'claude') {
    throw new UserError(
      `--merge-settings adds Claude Code hooks, which ${oneLine(account.name)} cannot run. Leave it out.`,
    )
  }
}

/** Splits off the arguments after `--`, which belong to the tool. */
function splitArgs(args: string[]): [own: string[], extra: string[]] {
  const split = args.indexOf('--')
  return split === -1 ? [args, []] : [args.slice(0, split), args.slice(split + 1)]
}

async function runCommand(args: string[]): Promise<number> {
  const [own, extraArgs] = splitArgs(args)
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      agent: { type: 'string', short: 'a' },
      project: { type: 'string', short: 'p', default: '.' },
      name: { type: 'string', short: 'n' },
      new: { type: 'boolean', default: false },
      dangerous: { type: 'boolean', default: false },
      'merge-settings': { type: 'string' },
    },
  })
  const [account, ...prompt] = positionals
  if (!account) throw new UserError('Choose an account: mthop run <account>. See "mthop accounts".')
  const hooks = userHooks(values['merge-settings'])
  const bus = openBus()
  const chosen = pickAccount(accounts(), account)
  requireHooksSupport(chosen, hooks)
  const shared = {
    hooks,
    dangerous: values.dangerous,
    prompt: prompt.join(' ') || undefined,
    extraArgs,
  }
  let replace = values.new
  if (values.name && !replace && !bus.isOnline(values.name) && bus.hasConversation(values.name)) {
    const choice = await askAboutTakenName(bus, values.name, chosen, values.agent)
    if (choice === 'cancel') return CANCELLED_EXIT_CODE
    if (choice === 'continue') {
      const ended = await resume(bus, values.name, accounts(), chosen.name, shared)
      return await followHandoffs(bus, ended, hooks)
    }
    replace = choice === 'replace'
  }
  const ended = await run(bus, {
    ...shared,
    agent: values.agent,
    account: chosen,
    project: values.project,
    name: values.name,
    replace,
  })
  return await followHandoffs(bus, ended, hooks)
}

/**
 * Lets the user continue the conversation that a name already has, or start over. Without a
 * terminal to ask in, `run` refuses the name and says what to type.
 */
async function askAboutTakenName(
  bus: Bus,
  name: string,
  account: Account,
  agent: string | undefined,
): Promise<'continue' | 'replace' | 'cancel' | 'refuse'> {
  const terminal = openTerminal()
  const saved = bus.peers().find((peer) => peer.name === name)
  if (!terminal || !saved) return 'refuse'
  const details = [
    oneLine(saved.account),
    saved.agent && `agent ${oneLine(saved.agent)}`,
    ago(saved.usedAt),
  ]
  const title = [
    `"${name}" already has a conversation (${details.filter(Boolean).join(', ')})`,
    ...(saved.lastText ? [`Last: ${saved.lastText.slice(0, 70)}`] : []),
  ]
  // Claude Code keeps a conversation's agent when it resumes it, whatever --agent says.
  const otherAgent = (agent ?? null) !== saved.agent
  const keeps = otherAgent
    ? ` with ${saved.agent ? `agent ${oneLine(saved.agent)}` : 'no agent'}`
    : ''
  const moves =
    account.name === saved.account
      ? ''
      : ` on ${oneLine(account.name)}, which receives its whole history`
  const starts = otherAgent && agent ? ` with agent ${oneLine(agent)}` : ''
  const restart = {
    value: 'replace',
    label: `Start a new one${starts}, and leave the old one in its history`,
  } as const
  const proceed = { value: 'continue', label: `Continue it${keeps}${moves}` } as const
  // A conversation only opens in the tool it was made with.
  const sameTool = accounts().find(({ name }) => name === saved.account)?.tool === account.tool
  const choices = !sameTool ? [restart] : starts ? [restart, proceed] : [proceed, restart]
  const labels = choices.map(({ label }) => label)
  const index = await pick(terminal.input, terminal.output, title, labels)
  return (index === undefined ? undefined : choices[index]?.value) ?? 'cancel'
}

async function resumeCommand(args: string[]): Promise<number> {
  const [own, extraArgs] = splitArgs(args)
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      on: { type: 'string' },
      all: { type: 'boolean', default: false },
      dangerous: { type: 'boolean', default: false },
      session: { type: 'string' },
      prompt: { type: 'string' },
      'merge-settings': { type: 'string' },
    },
  })
  const { session } = values
  // A name starts with a letter or a digit, so what looks like an option is refused here.
  if (session !== undefined) assertValidName(session)
  const [given, ...words] = session === undefined ? positionals : [session, ...positionals]
  if (values.prompt !== undefined && words.length > 0) {
    throw new UserError('Give the prompt with --prompt or as words, not both.')
  }
  const hooks = userHooks(values['merge-settings'])
  const bus = openBus()
  const name = given ?? (await chooseSession(bus, values.all))
  if (!name) return CANCELLED_EXIT_CODE
  const prompt = (values.prompt ?? words.join(' ')) || undefined
  const options = { dangerous: values.dangerous, prompt, extraArgs, hooks }
  const { on } = values
  if (hooks) {
    requireHooksSupport(pickAccount(accounts(), on ?? bus.session(name).account), hooks)
  }
  let ended: Ended | undefined
  if (on !== undefined && needsBrief(bus, name, accounts(), on)) {
    // First, so that a session with nothing to move does not ask for a terminal.
    closedSession(bus, name)
    const confirm = briefQuestion(name, pickAccount(accounts(), on), options)
    ended = await resumeFromBrief(bus, name, accounts(), on, options, confirm)
  } else {
    ended = await resume(bus, name, accounts(), on, options)
  }
  return ended ? await followHandoffs(bus, ended, hooks) : CANCELLED_EXIT_CODE
}

/** Asks before a brief of a conversation leaves for another tool. Needs a terminal to ask in. */
function briefQuestion(
  name: string,
  account: Account,
  { dangerous, prompt, extraArgs, hooks }: SharedOptions,
): (title: string[]) => Promise<boolean> {
  const terminal = openTerminal()
  if (!terminal) {
    // The prompt and the arguments may hold secrets, and errors end up in logs: they are not repeated.
    const again = prompt || dangerous || extraArgs.length > 0 || hooks
    const how = again ? ', with the same prompt and options added again' : ''
    throw new UserError(
      `A brief of "${name}" would go to ${providerOf(account)}, so it needs your yes. Run this in a terminal${how}: mthop resume ${plainWord(name)} --on ${plainWord(account.name)}`,
    )
  }
  // Cancel comes first, so that a reflexive Enter sends nothing.
  const rows = ['Cancel', `Start ${oneLine(account.name)} with the brief`]
  return async (title) => (await pick(terminal.input, terminal.output, title, rows)) === 1
}

/**
 * Reopens a session that stopped at a limit where the user chooses, as often as that happens.
 * Like any resume, it starts without the earlier `--dangerous` and tool arguments. The hooks of
 * `--merge-settings` stay, as they were read when the command started. A limit of a conversation
 * that was kept because none was reported for the new one is not this run's, so nothing is offered
 * for it.
 */
async function followHandoffs(
  bus: Bus,
  first: Ended,
  hooks: UserHooks | undefined,
): Promise<number> {
  let ended = first
  while (!ended.killed && !ended.keptEarlier) {
    const target = await offerHandoff(
      bus,
      ended.name,
      readConfig(dataFolder()).handoff,
      openTerminal,
    )
    if (!target) break
    const options = { dangerous: false, prompt: undefined, extraArgs: [], hooks }
    ended = await resume(bus, ended.name, accounts(), target, options)
  }
  return ended.exitCode
}

function openTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined
  return { input: process.stdin, output: process.stdout }
}

function handoffCommand(args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { off: { type: 'boolean', default: false } },
  })
  const [from, ...targets] = positionals
  const config = readConfig(dataFolder())
  if (!from) {
    const rows = Object.entries(config.handoff).map(([name, to]) => [name, to.join(', ')])
    if (rows.length > 0) print(table([['STOPPED ON', 'OFFERS'], ...rows]))
    else print('Off. To turn it on: mthop handoff <account> <other account>...')
    return
  }
  if (values.off === targets.length > 0) {
    throw new UserError('Usage: mthop handoff <account> <other account>... | <account> --off')
  }
  const next = setHandoff(config, accounts(), from, targets)
  writeConfig(dataFolder(), next)
  const { name } = pickAccount(accounts(), from)
  const offered = next.handoff[name]?.map(oneLine).join(', ')
  print(
    offered
      ? `When a session of ${oneLine(name)} stops at a limit and you close it, mthop will offer: ${offered}.\nNothing moves until you confirm. The chosen account receives the whole conversation.`
      : `Sessions of ${oneLine(name)} are no longer offered another account.`,
  )
}

/** Shows the closed sessions, latest first. Undefined when the user cancels. */
async function chooseSession(bus: Bus, all: boolean): Promise<string | undefined> {
  const here = process.cwd()
  const saved = bus.peers().filter((peer) => peer.conversation && (all || peer.cwd === here))
  const closed = saved
    .filter((peer) => peer.status === 'offline')
    .sort((a, b) => b.usedAt - a.usedAt)
  if (closed.length === 0) {
    const open = saved.map((peer) => peer.name).join(', ')
    const reason = open ? `Already open: ${open}.` : 'No sessions to reopen.'
    throw new UserError(all ? reason : `${reason} For other folders: mthop resume --all`)
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UserError(`Choose one: mthop resume <${closed.map((peer) => peer.name).join('|')}>`)
  }
  const rows = table(
    closed.map((peer) => [
      peer.name,
      peer.account,
      ago(peer.usedAt),
      ...(all ? [peer.cwd] : []),
      peer.lastText ?? '',
    ]),
  ).split('\n')
  const title = all ? 'Reopen a session:' : `Reopen a session of ${oneLine(basename(here))}:`
  const index = await pick(process.stdin, process.stdout, [title], rows)
  return index === undefined ? undefined : closed[index]?.name
}

function ago(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`
  return `${Math.floor(minutes / (24 * 60))}d ago`
}

async function accountsCommand(args: string[]): Promise<void> {
  parseArgs({ args })
  const found = accounts()
  if (found.length === 0) {
    throw new UserError('Neither claude nor agy is installed. Install one of them first.')
  }
  // A tool that cannot be started is shown as such, and does not keep the others from the list.
  const signedIn = await Promise.all(
    found.map(async (account) =>
      isScriptOnly(account.tool) ? undefined : await isSignedIn(account),
    ),
  )
  const rows = found.map(({ name, tool, home }, index) => {
    const answer = signedIn[index]
    const state =
      answer === undefined
        ? `unknown: needs ${tool}.exe`
        : answer
          ? 'yes'
          : `no: mthop login ${plainWord(name)}`
    return [name, tool, state, home ?? '(default)']
  })
  print(table([['ACCOUNT', 'TOOL', 'SIGNED IN', 'DIRECTORY'], ...rows]))
  print('\nStart a session: mthop run <account>\nAdd an account:  mthop add <name>')
}

/** The accounts, or undefined with a warning, for output that a program needs without them too. */
function readableAccounts(consequence: string): Account[] | undefined {
  try {
    return accounts()
  } catch (error) {
    const why = error instanceof Error ? oneLine(error.message) : 'unknown error'
    process.stderr.write(`mthop: the accounts could not be read, so ${consequence}: ${why}\n`)
    return undefined
  }
}

async function usageCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean', default: false } } })
  const found = values.json ? (readableAccounts('no usage is listed') ?? []) : accounts()
  if (process.stderr.isTTY) process.stderr.write('Asking each tool, this takes a few seconds...\n')
  const scripts = new Set(found.map(({ tool }) => tool).filter(isScriptOnly))
  for (const tool of scripts) {
    process.stderr.write(
      `mthop: ${tool} is only a script, which mthop does not run. Install ${tool}.exe to see its usage.\n`,
    )
  }
  const readings = await Promise.all(
    found.map(async (account) => {
      const reading = scripts.has(account.tool) ? undefined : readUsage(account)
      // It rejects for a tool that cannot be started. In JSON that is only this account's error.
      const groups = await (values.json ? reading?.catch(() => undefined) : reading)
      return { account, groups, readAt: Date.now() }
    }),
  )
  if (values.json) {
    print(safeJson(readings.flatMap(usageEntries)))
    return readings.some(({ groups }) => groups) ? 0 : 1
  }
  const left = (limit: Limit | undefined) => (limit ? `${limit.percentLeft}%` : '-')
  const rows = readings.flatMap(({ account: { name }, groups }) =>
    (groups ?? [{ name: 'unknown', limits: [] }]).map((group) => {
      const short = group.limits.find((limit) => limit.window === '5h')
      const week = group.limits.find((limit) => limit.window === 'week')
      const label = group.name ? `${name} (${group.name})` : name
      return [label, left(short), left(week), week?.resets ?? '']
    }),
  )
  print(table([['ACCOUNT', '5H LEFT', 'WEEK LEFT', 'WEEK RESETS'], ...rows]))
  return 0
}

/** What `usage --json` prints for one limit, or for an account or group with none known. */
interface UsageEntry {
  account: string
  tool: Account['tool']
  group: string
  window: Limit['window'] | null
  percent_left: number | null
  resets: string
  resets_at: number | null
  read_at: number
  error: string | null
}

function usageEntries({
  account: { name, tool },
  groups,
  readAt,
}: {
  account: Account
  groups: UsageGroup[] | undefined
  readAt: number
}): UsageEntry[] {
  const entry = { account: name, tool, read_at: readAt }
  const none = { window: null, percent_left: null, resets: '', resets_at: null }
  if (!groups) {
    // In words of mthop: what the tool printed may hold anything.
    const error = isScriptOnly(tool)
      ? 'the tool is only a script, which mthop does not run'
      : findTool(tool, process.env['PATH'] ?? '') === undefined
        ? 'the tool is not installed'
        : 'the tool did not report its usage'
    return [{ ...entry, ...none, group: '', error }]
  }
  return groups.flatMap((group): UsageEntry[] => {
    if (group.limits.length === 0) {
      const error = 'the tool reported no known limit of this group'
      return [{ ...entry, ...none, group: group.name, error }]
    }
    return group.limits.map((limit) => ({
      ...entry,
      group: group.name,
      window: limit.window,
      percent_left: limit.percentLeft,
      resets: limit.resets,
      resets_at: limit.resetsAt,
      error: null,
    }))
  })
}

async function addCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { dir: { type: 'string' } },
  })
  const [name, ...rest] = positionals
  if (!name || rest.length > 0) throw new UserError('Usage: mthop add <name> [--dir <path>]')
  requireTool('claude')
  const config = readConfig(dataFolder())
  const account = prepareAccount(name, values.dir, homedir(), config.accounts)
  const isNew = !config.accounts[account.name] && !isClaudeHome(account.home)
  const added = { ...config.accounts, [account.name]: account.home }
  writeConfig(dataFolder(), { ...config, accounts: added })
  print(`Added ${oneLine(account.name)} (${oneLine(account.home)}).`)
  if (isNew) {
    print('It starts empty: plugins, settings, agents and skills of other accounts are not copied.')
  }
  return await signIn(account, await isSignedIn(account))
}

async function loginCommand(args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true })
  const [name, ...rest] = positionals
  if (!name || rest.length > 0) throw new UserError('Usage: mthop login <account>')
  return await signIn(pickAccount(accounts(), name), false)
}

async function signIn(account: Account, already: boolean): Promise<number> {
  const name = oneLine(account.name)
  const word = plainWord(account.name)
  if (!already) print(`Signing in to ${name}. Use the account you want for this name.`)
  if (already || (await login(account))) {
    print(`${name} is signed in. Start a session: mthop run ${word}`)
    return 0
  }
  print(`${name} is not signed in yet. Try again: mthop login ${word}`)
  return 1
}

function oneOf<T extends string>(value: string, allowed: readonly T[], flag: string): T {
  const match = allowed.find((item) => item === value)
  if (!match) {
    throw new UserError(`${flag} must be one of: ${allowed.join(', ')}.`)
  }
  return match
}

async function monitorCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      once: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      window: { type: 'string', short: 'w', default: '1h' },
      sort: { type: 'string', short: 's', default: 'burn' },
      filter: { type: 'string', short: 'f', default: 'all' },
      interval: { type: 'string', default: '2' },
      'no-quota': { type: 'boolean', default: false },
    },
  })
  const window = oneOf<TimeWindow>(values.window, ['15m', '1h', 'today', 'session'], '--window')
  const sort = oneOf<SortKey>(values.sort, ['burn', 'context', 'idle', 'ram', 'name'], '--sort')
  const filter = oneOf<FilterMode>(values.filter, ['all', 'active', 'alerts'], '--filter')
  const intervalSec = Number(values.interval)
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
    throw new UserError('--interval takes a positive number of seconds.')
  }
  const clampedIntervalSec = Math.max(0.5, Math.min(60, intervalSec))

  const bus = openBus()
  const quota = !values['no-quota']
  const oneShot = values.json || values.once || !process.stdout.isTTY || !process.stdin.isTTY
  const collector = new MonitorCollector({
    bus,
    accounts: accounts(),
    quota,
    autoQuota: !oneShot,
  })
  try {
    if (values.json) {
      const snapshot = await collector.collect(window)
      print(safeJson(snapshot))
      return 0
    }
    if (oneShot) {
      const snapshot = await collector.collect(window)
      const ttyCols = process.stdout.isTTY ? process.stdout.columns : 0
      const envCols = Number(process.env['COLUMNS'])
      const rawWidth =
        ttyCols > 0 ? ttyCols : Number.isFinite(envCols) && envCols > 0 ? Math.floor(envCols) : 80
      const width = Math.max(60, rawWidth)
      process.stdout.write(renderOnce(snapshot, { width, sort, filter }))
      return 0
    }

    return await runMonitorTui({
      collector,
      window,
      sort,
      filter,
      intervalMs: Math.round(clampedIntervalSec * 1000),
      insideSession: isInsideSession(),
    })
  } finally {
    collector.dispose()
    bus.close()
  }
}

function peersCommand(args: string[]): void {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean' } } })
  const bus = openBus()
  const peers = bus.peers()
  if (values.json) {
    // Agents read this, so it leaves out what other sessions said and where that is saved, what the
    // tool said at a limit, and the ids of conversations.
    const found = readableAccounts('"resumable" is null')
    const resumable = found && resumableCheck(bus, found)
    const list = peers.map(({ name, status, account, cwd, agent, pid, usedAt, limit }) => ({
      name,
      status,
      account,
      cwd,
      agent,
      pid: status === 'offline' ? null : pid,
      used_at: usedAt > 0 ? usedAt : null,
      limited: limit !== null,
      resumable: resumable ? resumable(name) : null,
    }))
    print(safeJson(list))
    return
  }
  const self = currentSession(bus)
  const rows = peers.map((peer) => [
    peer.name === self ? `${peer.name} (you)` : peer.name,
    peer.status,
    peer.account,
    peer.cwd,
  ])
  print(table([['NAME', 'STATUS', 'ACCOUNT', 'PROJECT'], ...rows]))
}

function renameCommand(args: string[]): void {
  const { positionals } = parseArgs({ args, allowPositionals: true })
  const [from, to, ...rest] = positionals
  if (!from || !to || rest.length > 0) throw new UserError('Usage: mthop rename <session> <name>')
  const bus = openBus()
  const { account } = bus.session(from)
  const tool = accounts().find(({ name }) => name === account)?.tool
  // Checked before it is repeated in the advice below, ignoring case as `bus.rename` does.
  assertValidName(to, to.toLowerCase())
  // Its own title would rename it back. agy also makes up titles, so those are not followed.
  if (tool !== 'agy' && bus.isOnline(from)) {
    throw new UserError(
      `"${from}" is open. In Claude Code, type /rename ${to} there. Or close it first.`,
    )
  }
  bus.rename(from, to)
  print(`Renamed ${from} to ${to}. To reopen it: mthop resume ${to}`)
}

function forgetSessions(bus: Bus, names: string[], usedBefore?: number): void {
  for (const { name, dropped } of bus.forget(names, usedBefore)) {
    const note = dropped === 0 ? '' : ` Undelivered messages dropped: ${dropped}.`
    print(`Forgot ${name}.${note}`)
  }
  print("Only mthop's record was removed: the conversation files of each tool were not touched.")
}

async function forgetCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      older: { type: 'string' },
      yes: { type: 'boolean', default: false },
      'unused-since': { type: 'string' },
    },
  })
  const since = values['unused-since']
  if (
    (values.older === undefined) === (positionals.length === 0) ||
    (values.older !== undefined && since !== undefined)
  ) {
    throw new UserError(
      'Usage: mthop forget [--unused-since <ms>] <session>... | --older <days> [--yes]',
    )
  }
  // A later time, such as one in microseconds, would turn the check off.
  if (since !== undefined && !(/^[1-9]\d*$/.test(since) && Number(since) <= Date.now())) {
    throw new UserError('--unused-since takes a time in epoch milliseconds, not in the future.')
  }
  if (values.older === undefined) {
    forgetSessions(openBus(), positionals, since === undefined ? undefined : Number(since))
    return 0
  }
  const days = Number(values.older)
  if (!(days > 0)) throw new UserError('--older takes a number of days.')
  const usedBefore = Date.now() - days * 24 * 60 * 60_000
  const bus = openBus()
  // A time of 0 means that none was ever noted, so that age is unknown.
  const old = bus
    .peers()
    .filter((peer) => peer.status === 'offline' && peer.usedAt > 0 && peer.usedAt < usedBefore)
  if (old.length === 0) {
    print(`No closed session has a last recorded use more than ${days} days ago.`)
    return 0
  }
  const rows = old.map((peer) => [peer.name, peer.account, ago(peer.usedAt), peer.cwd])
  print(table([['NAME', 'ACCOUNT', 'LAST RECORDED USE', 'PROJECT'], ...rows]))
  if (!values.yes) {
    const terminal = openTerminal()
    if (!terminal) {
      throw new UserError('Nothing was removed. Without a terminal to ask in, add --yes.')
    }
    const title = [`Remove these sessions from mthop (${old.length})?`]
    const choice = await pick(terminal.input, terminal.output, title, ['Cancel', 'Remove them'])
    if (choice !== 1) return CANCELLED_EXIT_CODE
  }
  forgetSessions(
    bus,
    old.map((peer) => peer.name),
    usedBefore,
  )
  return 0
}

async function addressAndText(positionals: string[], usage: string): Promise<[string, string]> {
  const [address, ...words] = positionals
  if (!address || words.length === 0) throw new UserError(`Usage: ${usage}`)
  const fromStdin = words.length === 1 && words[0] === '-'
  return [address, fromStdin ? await readAll(process.stdin) : words.join(' ')]
}

function report(bus: Bus, { id, recipient }: Message, address = recipient): void {
  if (recipient === USER) {
    print(`Sent #${id} to ${USER} (kept until your user reads it).`)
    return
  }
  const note = !bus.isOnline(recipient)
    ? ' (offline: kept for its next session)'
    : bus.session(recipient).limit === null
      ? ''
      : ' (stopped at a limit: kept until it continues)'
  const renamed = address === recipient ? '' : `, the new name of ${address}`
  print(`Sent #${id} to ${recipient}${renamed}${note}.`)
}

/** Posts to one session, or to every other open one. Returns the exit code. */
async function deliver(
  bus: Bus,
  sender: string,
  recipient: string,
  post: (name: string) => Message,
): Promise<number> {
  if (recipient !== EVERYONE) {
    const message = post(recipient)
    report(bus, message, recipient)
    await ring(bus, message.recipient)
    return 0
  }
  const open = bus.peers().filter((peer) => peer.status !== 'offline' && peer.name !== sender)
  if (open.length === 0) throw new UserError('No other session is open.')
  let exitCode = 0
  // Rung together, so that a listener that does not answer holds up no other.
  const rings: Promise<void>[] = []
  for (const { name } of open) {
    try {
      const message = post(name)
      rings.push(ring(bus, message.recipient))
      report(bus, message)
    } catch (error) {
      // One session that cannot take it must not keep the others from getting it.
      if (!(error instanceof UserError)) throw error
      process.stderr.write(`mthop: not sent to ${name}: ${error.message}\n`)
      exitCode = 1
    }
  }
  await Promise.all(rings)
  return exitCode
}

async function sendCommand(args: string[]): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true })
  const [recipient, body] = await addressAndText(positionals, `mthop send <name> ${TEXT}`)
  const bus = openBus()
  const sender = currentSession(bus) ?? TERMINAL
  return await deliver(bus, sender, recipient, (name) => bus.send(sender, name, body))
}

async function askCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { within: { type: 'string', default: '15' } },
  })
  const within = withinMs(values.within)
  const [recipient, body] = await addressAndText(positionals, `mthop ask <name> ${TEXT}`)
  const bus = openBus()
  const sender = ownSession(bus)
  return await deliver(bus, sender, recipient, (name) => bus.ask(sender, name, body, within))
}

function withinMs(minutes: string): number {
  const ms = Math.round(Number(minutes) * 60_000)
  // The time to reply by must still be a date, which also leaves out what is not finite.
  if (!(ms >= 1) || Number.isNaN(new Date(Date.now() + ms).getTime())) {
    throw new UserError('--within takes a number of minutes.')
  }
  return ms
}

function messageId(reference: string): number {
  const id = Number(reference.replace(/^#/, ''))
  if (!Number.isSafeInteger(id)) throw new UserError(`"${reference}" is not a message id.`)
  return id
}

/** Stricter than `messageId`, for ids that change what is stored. */
function listedId(reference: string): number {
  if (!/^#?[1-9]\d*$/.test(reference)) {
    throw new UserError(`"${reference}" is not a message id.`)
  }
  return messageId(reference)
}

async function replyCommand(args: string[]): Promise<void> {
  const { positionals } = parseArgs({ args, allowPositionals: true })
  const [reference, body] = await addressAndText(positionals, `mthop reply <id> ${TEXT}`)
  const id = messageId(reference)
  const bus = openBus()
  const sender = ownSession(bus)
  const message = bus.reply(sender, id, body)
  report(bus, message)
  await ring(bus, message.recipient)
}

/**
 * The session that may see and close only what it asked, or undefined for the user. An agy one that
 * mthop cannot tell which session it is gets refused. A Claude Code started without mthop carries no
 * mark, so it counts as the user.
 */
function askingSession(bus: Bus): string | undefined {
  return isInsideSession() ? ownSession(bus) : undefined
}

function asksCommand(args: string[]): void {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean', default: false } } })
  const bus = openBus()
  const questions = bus.openQuestions(askingSession(bus))
  if (values.json) {
    const list = questions.map(({ id, sender, recipient, body, sentAt, replyBy, deliveredAt }) => ({
      id,
      sender,
      recipient,
      body,
      sent_at: sentAt,
      reply_by: replyBy,
      delivered_at: deliveredAt,
    }))
    print(safeJson(list))
  } else if (questions.length === 0) {
    print('No open questions.')
  } else {
    for (const question of questions) print(questionText(question))
  }
}

function questionText({ id, sender, recipient, body, sentAt }: Letter): string {
  const time = new Date(sentAt).toLocaleString()
  const who = `${oneLine(sender)} -> ${oneLine(recipient)}`
  return `#${id} ${time} ${who}\n  ${clipLine(body, 78)}\nClose: mthop close ${id}`
}

async function closeCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
  })
  if (positionals.length === 0) throw new UserError('Usage: mthop close [--json] <id>...')
  const ids = positionals.map(listedId)
  const bus = openBus()
  const { closed, already, told } = bus.closeQuestions(askingSession(bus), ids)
  if (values.json) print(safeJson({ closed, already }))
  else {
    const list = (those: number[]) => those.map((id) => `#${id}`).join(', ') || 'none'
    print(`Closed: ${list(closed)}. Already answered or closed: ${list(already)}.`)
  }
  await Promise.all(told.map((name) => ring(bus, name)))
}

/** What the user does as `@user`. With `--json`, only the id of the one message is printed. */
async function userCommand([action, ...args]: string[]): Promise<number> {
  if (action === 'inbox') {
    inboxCommand(args)
    return 0
  }
  if (action !== 'send' && action !== 'ask' && action !== 'reply') {
    throw new UserError('Usage: mthop user send|ask|reply|inbox. See "mthop --help".')
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false }, within: { type: 'string' } },
  })
  if (values.within !== undefined && action !== 'ask') {
    throw new UserError('--within is only for "mthop user ask".')
  }
  const within = withinMs(values.within ?? '15')
  const target = action === 'reply' ? '<id>' : '<name>'
  const [address, body] = await addressAndText(
    positionals,
    `mthop user ${action} ${target} ${TEXT}`,
  )
  const bus = openBus()
  const post = (name: string) => {
    if (action === 'reply') return bus.reply(USER, messageId(name), body)
    return action === 'ask' ? bus.ask(USER, name, body, within) : bus.send(USER, name, body)
  }
  if (action !== 'reply' && address === EVERYONE) {
    if (values.json) throw new UserError('--json takes one session, not "all".')
    return await deliver(bus, USER, address, post)
  }
  const message = post(address)
  if (values.json) print(safeJson({ id: message.id }))
  else report(bus, message, action === 'reply' ? message.recipient : address)
  await ring(bus, message.recipient)
  return 0
}

function inboxCommand(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: 'boolean', default: false },
      peek: { type: 'boolean', default: false },
      unanswered: { type: 'boolean', default: false },
      read: { type: 'string' },
    },
  })
  // Makes new again what this run took from the mailbox, once it has taken something.
  let giveBack: () => void = () => undefined
  // A reader that has gone, as in a pipe to a program that ended, gets no stack trace, and all the
  // messages of this run are new again, also any it was given. No other run took them meanwhile.
  process.stdout.once('error', () => {
    giveBack()
    process.stderr.write('mthop: the output could not be written.\n')
    process.exitCode = 1
  })
  if (values.read !== undefined) {
    if (values.peek || values.unanswered) {
      throw new UserError('--read does not combine with --peek or --unanswered.')
    }
    const ids = values.read.split(',').map(listedId)
    const marked = openBus().markRead(ids)
    if (values.json) print(safeJson(marked))
    return
  }
  const view = values.unanswered ? 'unanswered' : values.peek ? 'peek' : 'new'
  const bus = openBus()
  const letters = bus.inbox(view)
  if (view === 'new') {
    giveBack = () => {
      bus.markUnread(letters.map(({ id }) => id))
    }
  }
  if (values.json) {
    const list = letters.map(({ id, sender, body, sentAt, needsReply, replyBy, replyTo }) => ({
      id,
      sender,
      body,
      sent_at: sentAt,
      needs_reply: needsReply,
      reply_by: replyBy,
      reply_to: replyTo,
    }))
    print(safeJson(list))
  } else if (letters.length === 0) {
    print(view === 'unanswered' ? 'No unanswered questions.' : 'No new messages.')
  } else {
    for (const letter of letters) print(letterText(letter))
  }
}

function letterText(letter: Letter): string {
  const { id, sender, body, sentAt, replyTo } = letter
  const time = new Date(sentAt).toLocaleString()
  const about = replyTo === null ? '' : ` (about #${replyTo})`
  const answer = TEXT === '-' ? TEXT : `'${TEXT}'`
  const asks = awaitsReply(letter) ? `\nAnswer: mthop user reply ${id} ${answer}` : ''
  return `#${id} ${time} from ${oneLine(sender)}${about}\n  ${visible(body).replaceAll('\n', '\n  ')}${asks}`
}

function logCommand(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: { limit: { type: 'string', short: 'l', default: '20' }, json: { type: 'boolean' } },
  })
  const limit = Number(values.limit)
  if (!Number.isInteger(limit) || limit < 1) throw new UserError('--limit takes a whole number.')
  const messages = openBus().history(limit)
  if (values.json) print(safeJson(messages))
  else for (const message of messages) print(logLine(message))
}

function logLine(message: Message): string {
  const { id, sender, recipient, body, sentAt, deliveredAt, needsReply, replyTo } = message
  const time = new Date(sentAt).toLocaleTimeString()
  const kind = needsReply ? ' (asks)' : replyTo === null ? '' : ` (reply to #${replyTo})`
  const state = deliveredAt === null ? ' (pending)' : ''
  return `#${id} ${time} ${sender} -> ${recipient}${kind}${state}\n  ${body.replaceAll('\n', '\n  ')}`
}

async function listenCommand(args: string[]): Promise<void> {
  parseArgs({ args })
  const bus = openBus()
  const name = ownSession(bus)
  if (isLeftover(bus, name)) throw new UserError('This session was started again elsewhere.')
  const conversation = process.env['ANTIGRAVITY_CONVERSATION_ID']
  if (conversation) recordAgyConversation(bus, name, conversation)
  const messages = await listen(bus, name)
  if (messages.length === 0)
    print('Not listening: another listener is active or the session ended.')
  else print(`${render(messages)}\nRun \`mthop listen\` in the background again to keep receiving.`)
}

/** A text field of the JSON that Claude Code gives its hooks. */
function field(input: unknown, key: string): string | undefined {
  const value: unknown =
    typeof input === 'object' && input ? Object.entries(input).find(([k]) => k === key)?.[1] : null
  return typeof value === 'string' ? value : undefined
}

/** Takes over the name that the user gave the session with `/rename`, or undoes it when it is taken. */
function followTitle(bus: Bus, name: string, title: string | undefined): void {
  const next = toName(title ?? '')
  if (next === '' || next === name) return
  const hookEventName = 'UserPromptSubmit'
  try {
    bus.rename(name, next)
    const additionalContext = `Your name on mthop is now "${next}".`
    const systemMessage = `mthop: this session is now "${next}".`
    print(safeJson({ systemMessage, hookSpecificOutput: { hookEventName, additionalContext } }))
  } catch (error) {
    if (!(error instanceof UserError)) throw error
    const systemMessage = `mthop: ${error.message} This one is still "${name}".`
    const hookSpecificOutput = { hookEventName, sessionTitle: name }
    print(safeJson({ systemMessage, hookSpecificOutput }))
  }
}

/** Runs as a Claude Code background hook: stderr plus exit code 2 wakes the session. */
async function hookCommand(): Promise<number> {
  const bus = openBus()
  const name = ownSession(bus)
  if (isLeftover(bus, name)) return 0
  const input: unknown = JSON.parse(await readAll(process.stdin))
  if (field(input, 'hook_event_name') === 'StopFailure') {
    bus.recordLimit(name, field(input, 'last_assistant_message') ?? 'limit reached')
    return 0
  }
  if (field(input, 'hook_event_name') === 'UserPromptSubmit') {
    followTitle(bus, name, field(input, 'session_title'))
    return 0
  }
  const conversation = field(input, 'session_id')
  const launcher = process.env['MTHOP_LAUNCHER']
  if (conversation)
    bus.recordConversation(
      name,
      conversation,
      field(input, 'transcript_path') ?? null,
      field(input, 'last_assistant_message'),
      // The launcher may have closed the session, or put its earlier one back, since the check above.
      launcher === undefined ? undefined : Number(launcher),
    )

  // After a switch of account, Claude Code first asks whether to continue. A message taken
  // now would be lost with that screen, so wait for the copy to start or for a first turn.
  const asking =
    field(input, 'hook_event_name') === 'SessionStart' &&
    conversation === process.env['MTHOP_COPIED_CONVERSATION']
  if (asking) return 0

  const messages = await listen(bus, name)
  if (messages.length === 0) return 0
  process.stderr.write(render(messages))
  return HOOK_WAKE_EXIT_CODE
}

async function updateCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { check: { type: 'boolean', default: false } },
  })
  return await runUpdate({
    currentVersion: version(),
    packageRoot: fileURLToPath(new URL('..', import.meta.url)),
    checkOnly: values.check,
  })
}

function version(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  )
  return typeof manifest === 'object' && manifest && 'version' in manifest
    ? String(manifest.version)
    : 'unknown'
}

async function main([command, ...args]: string[]): Promise<number> {
  if (command && USER_COMMANDS.includes(command)) refuseInsideSession(command)
  switch (command) {
    case 'run':
      return await runCommand(args)
    case 'resume':
      return await resumeCommand(args)
    case 'accounts':
      await accountsCommand(args)
      return 0
    case 'usage':
      return await usageCommand(args)
    case 'add':
      return await addCommand(args)
    case 'login':
      return await loginCommand(args)
    case 'handoff':
      handoffCommand(args)
      return 0
    case 'peers':
      peersCommand(args)
      return 0
    case 'monitor':
      return await monitorCommand(args)
    case 'rename':
      renameCommand(args)
      return 0
    case 'forget':
      return await forgetCommand(args)
    case 'send':
      return await sendCommand(args)
    case 'ask':
      return await askCommand(args)
    case 'reply':
      await replyCommand(args)
      return 0
    case 'asks':
      asksCommand(args)
      return 0
    case 'close':
      await closeCommand(args)
      return 0
    case 'user':
      return await userCommand(args)
    case 'log':
      logCommand(args)
      return 0
    case 'listen':
      await listenCommand(args)
      return 0
    case 'hook':
      return await hookCommand()
    case 'update':
      return await updateCommand(args)
    case '-v':
    case '--version':
      print(version())
      return 0
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      process.stdout.write(HELP)
      return 0
    default:
      throw new UserError(`Unknown command "${command}". Run "mthop --help".`)
  }
}

/** Errors from parseArgs are about the user's input too. */
function isUsageError(error: unknown): error is Error {
  return (
    error instanceof UserError ||
    (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS_'))
  )
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (!isUsageError(error)) throw error
  // Programs that send as the user, close, or forget with a time, read the refusal as one line.
  const program =
    process.argv[2] === 'user' ||
    process.argv[2] === 'close' ||
    (process.argv[2] === 'forget' && process.argv.some((arg) => arg.startsWith('--unused-since')))
  const why = program ? oneLine(error.message) : visible(error.message)
  process.stderr.write(`mthop: ${why}\n`)
  process.exitCode = 1
}
