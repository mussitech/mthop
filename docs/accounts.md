# Accounts and sessions

## Accounts

mthop finds `~/.claude`, every `~/.claude-<name>` already in use, and agy. `mthop add work` creates a
separate Claude Code profile in `~/.claude-work`, the way
[Claude Code documents it](https://code.claude.com/docs/en/authentication), and opens the normal
sign-in. A new account starts with its own empty settings, agents and skills. To sign in again:
`mthop login work`.

A new account starts empty. Claude Code keeps plugins, settings, agents and skills per account, and mthop
does not copy them. To install a plugin in one: `CLAUDE_CONFIG_DIR=~/.claude-work claude plugin install <plugin>`
(add its marketplace first, with `claude plugin marketplace add`).

Accounts you add are kept in `~/.mthop/config.json`. For a profile that lives elsewhere, use
`mthop add work --dir <path>`. To forget one, delete its line there; its files are not touched.

`mthop usage` shows how much of each plan is left. It asks each tool with its own command, so it takes a
few seconds, and it starts no model turn. A `-` means that the tool did not report that limit.

## Pick up where you left off

Go to the project and run `mthop resume`. It lists the closed sessions of that folder, latest first,
with their account and the last thing the agent said:

```
Reopen a session of web:
> web          claude-work  5m ago  The build passes. Next is the login page.
  web-reviews  claude       2h ago  Found two issues in the form.
```

Choose with the arrow keys and press enter. `--all` lists every folder.

## Bring in a conversation you already have

A session that was started without mthop is not on the bus. Close it, then reopen it through mthop in
the same folder, with the account it belongs to:

```sh
mthop run claude -n api -- -c                 # the latest conversation of this folder
mthop run claude -n api -- --resume <id>      # a certain one
```

It keeps its history. After that, `mthop resume api` is enough. For agy, use `-- --conversation <id>`
in the second form.

## Rename a session

In an open Claude Code session, type `/rename web`. The bus follows with your next prompt. Spaces and
accents are replaced, so `/rename My API` becomes `My-API`. If another session has the name, mthop says so
and puts the old title back.

For agy, open or closed, and for closed Claude Code sessions: `mthop rename api web`. agy's own `/rename`
does not reach the bus, because agy also makes up titles and does not say which ones are yours.

The conversation, the history and the messages waiting for it move to the new name.
Messages sent to the old name still reach it. Any new start under the current name, with `--new` or not,
keeps the old names. An old name that another session has since taken, or whose session was removed,
reaches only a session that has that name now; with none, mthop refuses.

## Continue on another account

Started something on your personal account that belongs to work? Close the session and move it:

```sh
mthop resume api --on work
```

The conversation, project, agent and bus name carry over, and so do the messages waiting for it.
Claude Code notices that the conversation came from another account and asks before continuing in a
copy, because its history will be sent to the new one. The original stays in the first account.
mthop puts the copy in the other profile before that question, so it stays there if you decline.

- Without `--on`, `resume` continues on the same account.
- The conversation itself moves only between accounts of the same tool. Between Claude Code and agy,
  see below.
- A name holds one conversation. When you `mthop run` a name that has one, it asks whether to continue it
  or to start a new one. A conversation keeps its agent: to change the agent, start a new one. `--new` starts a new one without asking.
  The older conversation is then only in the tool's own history. It stays under the name when Claude
  Code closes before it reports a conversation or sends a message, unless the session was renamed
  meanwhile. Claude Code reports one as soon as it has opened, also when nothing was said. With its
  hooks turned off it reports none, so the new conversation is then only in its own history.

## Between Claude Code and agy

```sh
mthop resume api --on agy       # a Claude Code session, in agy
mthop resume api --on work      # an agy session, in Claude Code
```

Neither tool can open the other's conversation, so mthop starts a **new** one under the same name,
with the same project and pending messages, and tells it to read a brief of the old one. mthop asks
first, in a terminal, because the brief goes to the provider of the chosen account: Anthropic for a
Claude account, or the endpoint that your setup names. The question says so when
`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or
`CLAUDE_CODE_USE_FOUNDRY` is set in your shell. Claude Code's settings files are not checked, your own
or the project's `.claude/settings.json`, so an endpoint defined there receives the brief without
being named. The question shows the conversation and the start of your last message, and starts on
"Cancel".

- The brief is made on your machine, with no model call, so it works when the account is at its limit:
  the last compaction summary, if any, and what you and the agent wrote after it. Over about 60,000
  characters, the oldest go first. Each line of what was said is quoted with `> `. Tool calls, tool
  output, thinking and system messages are left out. Nothing filters what was said, so a secret typed
  in the chat is in it.
- From Claude Code, the brief also has the messages that compaction kept and your slash commands, and
  leaves out system reminders and subagents. Text that you took back with a rewind can still be in it:
  mthop reads the saved file in order and does not follow its branches.
- From agy, mthop reads `transcript_full.jsonl` in agy's `brain` folder, and changes nothing there.
  What mthop itself told agy is left out. A rewind is recognised when agy numbers the new steps again,
  and what it undid is left out. A rewind with nothing typed after it, and rare leftovers of an
  undone run, can stay in the brief. If the file is missing, has nothing said, or has a line in a form
  that mthop does not know, such as a recording in your message, nothing is started.
- A conversation that itself started from a brief carries only what was said in it, not the brief.
- The brief is in a folder of its own under `~/.mthop/briefs`, readable only by you, while the new
  session is open. agy is started with `--add-dir` for that folder alone, so that it may read it.
  Claude Code is not: unless you pass `--dangerous`, mthop gives it no permission to read the brief.
  If you refuse, it is told to say so and stop. mthop removes the folder when the session closes, and
  one left by a killed mthop at the next move.
- When the new tool closes before it reports a conversation or sends a message, the name keeps the old
  one, unless the session was renamed meanwhile. The same holds when you start over with `--new`.
  Claude Code reports one as soon as it has opened, also when nothing was said; with its hooks turned
  off it reports none. agy reports one only when its agent runs `mthop listen` (or, without mthop's
  environment variables, another `mthop` command). So a new conversation that was not reported is
  only in the tool's own history.
- An agent (`-a`) does not carry over. `--dangerous`, a prompt and arguments after `--` work as in any
  resume.
- The old conversation is not changed. The name now holds the new one, so mthop prints the command
  that brings the old one back, and keeps it in `~/.mthop/moved.log`:
  `mthop run claude -n api -p '<project>' --new -- --resume <id>`, or
  `mthop run agy -n api -p '<project>' --new -- --conversation <id>`.
- Going back takes the name, so the new conversation leaves the bus. When the tool reported its id,
  mthop also prints how to reopen it under another name, such as `api-agy` or `api-claude`.

## When a session stops at a limit

mthop tells the agents that wait for its reply, `mthop peers` shows it as `limited`, and new
messages are kept until it continues. This works for Claude Code sessions.

mthop can also offer to continue on another account of yours. This is **off by default**. You choose
which account may continue on which:

```sh
mthop handoff work home      # sessions of claude-work may be offered claude-home
mthop handoff                # show what is allowed
mthop handoff work --off
```

When you close a session that stopped, it asks:

```
"api" stopped at a limit of claude-work: You've hit your session limit
> Continue on claude-home, which receives its whole history
  Not now
```

Nothing moves by itself: you confirm here, and Claude Code asks again when it sees that the account
changed. An account you did not name is never offered. The session reopens without the earlier
`--dangerous` and tool arguments.

Use it with accounts you legitimately hold, such as a personal and a work one. Do not create accounts
to get around usage limits, and check your provider's terms, for example Anthropic's
[usage policy](https://www.anthropic.com/legal/aup).
