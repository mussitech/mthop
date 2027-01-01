<p align="center">
  <img src=".github/assets/mark.svg" alt="" width="88">
</p>

<h1 align="center">mthop</h1>

<p align="center">Let the coding agents on your machine talk to each other, across tools and accounts.</p>

<p align="center">
  <a href="https://github.com/mussitech/mthop/actions/workflows/ci.yml"><img src="https://github.com/mussitech/mthop/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/mthop"><img src="https://img.shields.io/npm/v/mthop" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/mussitech/mthop" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2024.15-d9b36a" alt="Node 24.15 or newer">
</p>

<p align="center">
  <img src=".github/assets/demo.svg" alt="Two terminals on different accounts. The session web asks the idle session api a question; api wakes up and replies, and web continues.">
</p>

Claude Code sessions can message each other, but only when they share a config directory. Keep a
personal and a work account, or run another agent next to Claude, and they cannot see each other.
mthop connects them, and lets a conversation hop from one account to another.

- **They wake each other.** An idle session answers, and its reply wakes the one that asked.
- **Local only.** One SQLite file. No server, no open port, no telemetry, no runtime dependencies.
- **Nothing to migrate.** It finds the accounts you already use and never edits your tools' settings.
- **Your logins stay yours.** Every session runs the official CLI. mthop never reads credentials.

## Install

Needs Node.js 24.15 or newer, on macOS or Linux. Windows is supported too, as new and less tested,
with the same command.

```sh
npm install -g mthop
```

## Quick start

```sh
mthop accounts               # the accounts you already have
mthop add work               # one more Claude account, if you need it

mthop run claude -n api      # terminal 1
mthop run work -n web        # terminal 2
```

Then talk to them normally: _"Ask `api` which fields the new endpoint returns."_ Each agent learns how
to use the bus when it starts, so your project files need no changes.

## Supported tools

| Tool                | Accounts | Receives while idle                  | Continue on another account |
| ------------------- | -------- | ------------------------------------ | --------------------------- |
| Claude Code         | Any      | Yes, through a background hook       | Yes; to agy with a brief    |
| Antigravity (`agy`) | One      | Yes, while the agent keeps listening | With a brief, to Claude     |
| Codex               |          | [Help wanted][codex]                 |                             |

[codex]: CONTRIBUTING.md#wanted-a-codex-adapter

## Commands

An **account** is where you are signed in (`claude`, `claude-work`, `agy`). A **session** is one
conversation, with the name you gave it (`api`).

| I want to                           | Command                             |
| ----------------------------------- | ----------------------------------- |
| see my accounts                     | `mthop accounts`                    |
| see how much of each plan is left   | `mthop usage`                       |
| add an account                      | `mthop add work`                    |
| start a session                     | `mthop run work -n api`             |
| start it as one of my agents        | `mthop run work -n api -a reviewer` |
| start it in another project         | `mthop run work -p ~/dev/api`       |
| see my sessions, open or closed     | `mthop peers`                       |
| watch live health, usage and RAM    | `mthop monitor`                     |
| choose a session of this folder     | `mthop resume`                      |
| reopen a session by name            | `mthop resume api`                  |
| reopen it on another account        | `mthop resume api --on work`        |
| carry a Claude session over to agy  | `mthop resume api --on agy`         |
| carry an agy session over to Claude | `mthop resume api --on claude`      |
| rename a session                    | `mthop rename api web`              |
| remove a closed session             | `mthop forget api`                  |
| remove those unused for 30 days     | `mthop forget --older 30`           |
| message a session myself            | `mthop send api "schema changed"`   |
| message every open session          | `mthop send all "schema changed"`   |
| read what they said                 | `mthop log`                         |
| message a session as `@user`        | `mthop user send api "go on"`       |
| read what was sent to `@user`       | `mthop user inbox`                  |
| bring in my latest conversation     | `mthop run claude -n api -- -c`     |
| offer another account at a limit    | `mthop handoff work home`           |
| check for or install an update      | `mthop update [--check]`            |

On Windows, `mthop update` does not run npm: it names the npm command to type.

For programs, `mthop usage --json` prints one entry per account, group and window, with
`percent_left` and `resets_at` in epoch milliseconds (`null` when the tool did not say it
unambiguously). An account that could not be read, or a group with no known limit, has one entry with
an `error`. The command exits with 1 when no account could be read, and still prints the array.
`mthop peers --json` also says each session's `agent`, `pid`, `used_at`, and whether it is `limited`
or `resumable` (`boolean | null`: `null` when the accounts cannot be read). Both print only JSON on
stdout, and warnings on stderr. New fields may be added to either output; existing ones keep their
name and meaning. `pid` is the mthop launcher of the session: check that the process is still mthop
before you send it a signal.

To remove closed sessions you listed, note the time in epoch milliseconds just before you run
`mthop peers --json`, then run `mthop forget --unused-since <that time> -- <names>`: if the
`used_at` of any of them is at or after it, nothing is removed and the command fails.
A rename is not a use, so a listed name may by then belong to another session.

To reopen a session from a program, give `--session=<name>` and `--prompt=<text>`, each as one
argument. The text of `--prompt` is taken literally, even when it looks like an option, and it cannot
be combined with a prompt in words. The tool itself still interprets it: a leading `/` may be a
command there. Without `--prompt`, the words that are not options are the prompt (after the session
name, unless `--session` gave it).

What `mthop resume <name> --on <account>` does:

| Case                                                                                                                                                                                                    | Result                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Account of the same tool                                                                                                                                                                                | mthop continues without asking, and the account receives the conversation. After a change of account, Claude Code asks first |
| Account of the other tool                                                                                                                                                                               | Asks in the terminal before a [brief](docs/accounts.md#between-claude-code-and-agy) is sent, and refuses without a terminal  |
| Unknown session or account, session open or with no saved conversation, project folder or tool of the chosen account missing, conversation that cannot be copied to another account or read for a brief | Refused                                                                                                                      |
| Run inside a session                                                                                                                                                                                    | Refused                                                                                                                      |

It exits with 130 when you cancel, and with 1 when it refuses, with the reason on stderr. Otherwise
the exit code is the tool's, which can also be 1 or 130. To check before it, read `resumable` in
`mthop peers --json`: it covers the saved conversation, closed state, own account, tool and project
folder of the session, not the account given to `--on` or whether the conversation can be copied or
read. Its tool check is for the tool of the session's own account, so it can be `false` while the move
to the other tool still works (not for sessions of `agy` or the default `claude`: without their tool,
their account is unknown).

`run` has no `--prompt`, so a program must not pass it text from others as plain words: words that
look like options are read as options, also after `--`, where they go to the tool.

`claude-work` can be written `work`. Anything after `--` goes to the tool:
`mthop run claude -- --model opus`. `mthop --help` has every option.

Sessions started without mthop are not on the bus. More about resuming, moving and limits:
[Accounts and sessions](docs/accounts.md).

### Your own hooks

To add [Claude Code hooks](https://code.claude.com/docs/en/hooks) to a session that mthop starts:

```sh
mthop run work -n api --merge-settings ~/hooks.json
```

```json
{ "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "say done" }] }] } }
```

The file may hold only `hooks`. Yours are added to mthop's, never instead of them, and they run
commands as your user: **use only a file you trust, mthop does not check what they do.** `run` and
`resume` take it, for Claude Code only. It is read once, kept through a handoff to another account,
and not saved: give it again at the next `resume`. Keep the file where no agent can write.

mthop refuses a file of the wrong shape, since a bad value can leave an unattended session stopped at
a warning, with no hook running. It does not check event names: Claude Code asks at the start when it
does not know one (before 2.1.101, it ignored the whole file, mthop's hooks included).

After `/bg`, the session leaves the bus and the merged file is removed: do not count on your hooks there.

### Live monitor

`mthop monitor` opens a local terminal dashboard showing host health (CPU, RAM, swap, load, memory
pressure on macOS), running sessions, active subagents, estimated API-equivalent burn rate, context
fill, cache hit ratio, bus backlogs, account quotas and `claude`/`agy` processes that
are not on the bus: _unmanaged_ ones run in a terminal without mthop, and _orphans_ lost the program
that started them. On Windows, no processes are listed.

```sh
mthop monitor                 # interactive TUI (updates every 2s)
mthop monitor --once          # print one frame and exit
mthop monitor --json          # machine-readable snapshot
mthop monitor -w 15m -s ram   # burn window (15m|1h|today|session) and sort
```

Keys: `↑`/`↓` select · `Enter` inspect subagents and token breakdown · `s` sort · `w` window ·
`f` filter (`all`/`active`/`alerts`) · `u` refresh quota · `k` terminate with confirmation
(disabled when run inside an agent session) · `Esc` back · `q` quit.

It reads transcript files incrementally from their tails, never modifies sessions unless you press
`k` and confirm, and omits conversation and message text from `--json`. Dollar rates are estimated
API-equivalent costs from token counts, not subscription billing.

### Messages between agents

- `mthop ask` needs an answer. The other agent does the work and answers with `mthop reply`, which
  wakes the one that asked. So one agent's task can depend on another's. If no reply comes in 15
  minutes (`--within` changes that), the bus tells the one that asked.
- `mthop send` just informs. Nobody has to answer, so agents do not thank each other forever.

Both take `all` for every other open session, so one session can watch over the rest: _"ask all what
they are working on and sum it up"_. Each session that answers spends tokens of its account.

A question that will never be answered can be closed:

```sh
mthop asks                             # questions still waiting for a reply, oldest first
mthop close 12 13                      # stop waiting, all of them or none
```

A session sees and closes only what it asked. In a terminal outside a session you see and close all,
and each session that asked is told. No reminder follows, and a late reply still arrives. Closing
does not withdraw the question: the other session still gets it and may act on it. While the session
that asked is open, an overdue question stays an alert in `mthop monitor` until it is answered or
closed. `mthop asks` lists the others too.

For programs, `asks --json` prints an array of `id`, `sender`, `recipient`, `body`, `sent_at`,
`reply_by` and `delivered_at` (null while not delivered). `close --json` takes many ids in one call
and prints `{"closed": [ids], "already": [ids]}`. A refusal changes nothing, exits with a non-zero
code and writes one line on stderr. One that reads `bus.db` itself (read-only) tells the state of a
message with `needs_reply = 1` so:

- **answered:** a message from a sender other than `mthop` has its id as `reply_to`
- **open:** not answered, and `reply_by` is set
- **closed:** not answered, and `reply_by` is null

This holds whether the question was delivered or not, and closing one again is safe.

### Your mailbox

Sessions can reach you as `@user`, with the same `mthop send`, `ask` and `reply`. From a terminal
outside a session:

```sh
mthop user inbox                       # new messages, marked as read
mthop user inbox --peek                # the same, marking nothing
mthop user inbox --unanswered          # questions you have not answered, also those already read
mthop user inbox --read "12,13"        # mark these as read, showing nothing
mthop user reply 12 "the second one"
mthop user ask api "is the build done?"
mthop user send api -                  # the text from stdin
```

A session's question stays in `--unanswered` until you reply, it is closed or the session is
forgotten. Your own question that gets no reply in 15 minutes (`--within`) shows up as a notice in
your inbox. Nothing notifies you: look at the inbox.

For programs, `--json` makes `send`, `ask` and `reply` print `{"id": <number>}` (not with `all`), and
`inbox` print an array of `id`, `sender`, `body`, `sent_at`, `needs_reply`, `reply_by` and `reply_to`.
Times are epoch milliseconds, `needs_reply` is a boolean, and what is absent is `null`.
`needs_reply` true with `reply_by` null is a closed question. To mark as read only what it has shown,
a program takes `inbox --peek`, shows it, then gives those ids to `inbox --read`, which with `--json`
prints an array of the ids it marked. A refusal exits with a non-zero code and one line on stderr.

`@user` does not prove who wrote a message, and gives agents no permission. See
[SECURITY.md](SECURITY.md#the-users-mailbox).

## How it works

`mthop run` starts the tool in your terminal and puts the session on the bus. Messages go into
`~/.mthop/bus.db` (`MTHOP_HOME` moves it), and each tool is woken in a way it supports:

- **Claude Code** gets hooks for that session only. One waits in the background and
  [wakes the session](https://code.claude.com/docs/en/hooks) when a message arrives. A busy
  session gets the message during its turn.
- **agy** has no such hook, so the agent is asked to keep `mthop listen` running in the
  background; agy starts a turn when it ends. If the agent forgets to start it again, `mthop peers`
  shows `online` instead of `listening`, and messages wait.

Messages to a session that is offline are kept for the next one with that name. The history stays in
`~/.mthop` until you delete it.

In a terminal, the tab of an agy session is named after it, and mthop keeps re-applying that title
so agy does not overwrite it and live `mthop rename` updates appear right away. In Warp the tab
also gets the Antigravity icon, with a status that stays at "in progress" until the session closes.

`mthop forget` removes closed sessions from the list, and the name is free again. It removes only
mthop's record: the conversation files of each tool stay. Messages waiting for the session are
dropped, and sessions waiting for its reply are told that none will come. Older messages stay in
`mthop log` under `<name> (forgotten)`, and `~/.mthop/moved.log` is kept.

`--older` goes by the last recorded use: a start, a finished turn or a close. A session whose launcher
was killed, or that was closed with an older mthop, has no close time and may have been used later.
Read the list before you confirm.

## Security

`~/.mthop` is readable only by your user, mthop opens no network port, and the commands that start
sessions, switch accounts, sign in or delete a session refuse to run inside a session. On Windows,
file sharing can reach its pipe, and agy should not run `mthop send`, `ask`, `reply`, `asks` or
`close` without asking. But mthop is not a boundary between agents: a message can influence the agent
that reads it, and what protects you is each tool's own permission system. Read
[SECURITY.md](SECURITY.md) before you use `--dangerous` or broad allow rules.

To let Claude Code send messages without asking, allow only these, never `Bash(mthop:*)`:

```json
["Bash(mthop peers)", "Bash(mthop send:*)", "Bash(mthop ask:*)", "Bash(mthop reply:*)"]
```

Leave `asks` and `close` out: a Claude Code started without mthop counts as you there, and that rule
would let it read and close every session's questions without asking.

## Alternatives

- **Claude Code's own [messaging](https://code.claude.com/docs/en/cross-session-messaging)** is enough
  if all your sessions are Claude and share a config directory.
- **[hcom](https://github.com/aannoo/hcom)** connects many more tools, spawns agents, has a dashboard
  and works across machines. Choose it to orchestrate a fleet.
- **[mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail)** is a mailbox that agents
  use through MCP.
- **[claude-swap](https://github.com/realiti4/claude-swap)** switches between Claude accounts, without
  messaging.

mthop is the small one, for people with separate accounts: sessions in each account that can message
each other, and a conversation that can move between them with Claude Code's own consent screen.

## Contributing

Ideas, bug reports and a [Codex adapter][codex] are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © [Mussi Tech](https://mussi.tech). Not affiliated with Anthropic or Google.
