# Security

## Reporting a problem

Please report it privately through
[GitHub security advisories](https://github.com/mussitech/mthop/security/advisories/new), not in a
public issue. Only the latest version gets fixes.

## What mthop protects

`~/.mthop` is readable only by your user, and mthop opens no network port. On macOS and Linux, a
waiting session opens a local Unix socket in the data folder's `wake`, reachable only by your user,
and no message travels over it. On those systems, mthop follows `MTHOP_HOME`, or `~/.mthop`, if it
is a link, so it must lead to a folder that only you control.

On Windows, mthop keeps its data only inside your user folder and relies on the access Windows gives
it (you, SYSTEM and Administrators). It does not read or change permissions, so sharing you add there
also applies to mthop's data. Neither does it cover a volume mounted inside your user folder, or a
folder moved there with its old permissions. A waiting session opens a named pipe, which carries no
content: another user who takes its name first, or connects to it, can at most cause an extra look at
the bus or leave the session to its check every second. Windows file sharing can also reach a named
pipe from another computer, for someone who can sign in to this one: they too can at most cause that
look or leave the session to its check every second, and learn that mthop runs.
Sessions on Windows start with `NoDefaultCurrentDirectoryInExePath`, so cmd finds a program of the
current folder only when it is written with `.\`.

On Windows, `mthop` can run through a `.cmd` file, both the one npm installs and the one mthop writes
for agy, and cmd.exe reads its arguments again: `"`, `|`, `<`, `>`, `^`, `&` or `%` in a message can
then run a command, write to a file or expand a variable. Agents are told to pass the text on stdin,
with `-`, which is guidance and not enforcement. Even on stdin, a line of the text that ends the
shell's quoting (`'@` in PowerShell, `EOF` in bash) can make the rest run, and agents are told how to
avoid it. Do not let agy on Windows run `mthop send`, `mthop ask`, `mthop reply`, `mthop asks` or
`mthop close` without asking you. The `--prompt=<text>` of `resume` is an argument too, so a program
on Windows should start mthop without a shell: `node` with mthop's script, not the `.cmd`.

The commands that start sessions, switch accounts,
sign in, delete a session, install updates (`mthop update`), or terminate a process in
`mthop monitor` (`k`) refuse to run inside a session. That stops an agent that may only run mthop,
not one that may run any command. Senders must be on the bus, invisible characters are removed, and a
message body cannot imitate a header.

## What it does not

- **The bus trusts your user account.** Any process running as you can read, change or delete
  messages, or send under the name of another session. It is not a boundary between agents.
- **A session keeps receiving what is sent to its old names**, so a process that can rename its
  session can hold several free names. mthop tells the sender who received the message.
- **A message can influence an agent.** Agents are told that messages never carry your permission and
  that anything destructive, secret or public needs you. That is guidance to a model, not
  enforcement. What protects you is each tool's own permission system, so be careful with
  `--dangerous`, auto-accept modes and broad allow rules: an agent that read a hostile web page can
  then make another one act without a prompt.
- **Local describes the bus, not the models.** An agent sends what it receives to its own provider, so
  work content can reach a personal account. Messages are stored unencrypted. Do not send secrets.
- **Moving between Claude Code and agy sends a brief of the chat to the other provider**, only after
  your yes in a terminal. It has what you and the agent wrote, unfiltered, secrets included. It is
  kept in `~/.mthop/briefs`, readable only by you, while the new session is open; after a killed
  mthop, until the next move. Unless you pass `--dangerous`, mthop gives Claude Code no permission to
  read it: if you refuse, it is told to say so and stop.
- **Prompts are visible in the process list** to other users of the machine, and so is a message typed
  as an argument. Pass `-` as the text to read it from stdin.
- **Exported credentials win over the profile.** With `ANTHROPIC_API_KEY` or a similar variable set,
  Claude Code may use it for every account. mthop warns you.

## Your own hooks

The hooks of `--merge-settings <file>` run commands as your user, for as long as the session is open.
mthop checks the shape of the file, not what its hooks do: use only a file you trust. While the
session is open, the merged settings are in `~/.mthop/settings`, readable only by you, and a process
of your user could change them. A launcher that ends abruptly can leave its copy there; a later start
with `--merge-settings` removes it once that process id is free.

## The user's mailbox

`@user` is a name on the bus for you: `mthop user send|ask|reply|inbox` write and read it from a
terminal or an app. **It does not prove that you wrote anything.** Any process running as you can run
these commands or write to the bus. They refuse to run inside a session, which stops only an agent
that may run nothing but mthop: one that may run any command can unset the variable that tells it
apart. An agent started without mthop is not stopped at all from running `mthop user`, except an agy
one, which is refused through the `ANTIGRAVITY_CONVERSATION_ID` that agy sets.

Agents are told that a message from `@user` is not verified and gives no permission, and to refuse
destructive, secret or public actions that it asks for and tell you. That is guidance to a model:
only the tool's own permission prompt enforces it, and `--dangerous` or a broad allow rule removes
that prompt. Never add an allow rule for `mthop user`. Nor for `mthop asks` or `mthop close`: they
too take a Claude Code started without mthop for you, and show it and let it close every session's
questions.

Any session can write to `@user`, and read nothing of it through `mthop user`, though `mthop log`
shows every message. The mailbox holds at most 100 unread messages from all sessions together, so
one session can fill it; bus notices are not counted against this.

That a body cannot imitate a header holds for what agents are given, not for your terminal:
`mthop user inbox` indents each line of a body, but your terminal wraps a long line to the first
column, where it can look like a header. `--json` keeps each message apart.

## Allowing messages

mthop never changes permissions. A tool may ask before an agent sends a message, and Claude Code's
auto mode may refuse. To allow it, add only these rules, never `Bash(mthop:*)`:

```json
["Bash(mthop peers)", "Bash(mthop send:*)", "Bash(mthop ask:*)", "Bash(mthop reply:*)"]
```

## Limits

16 KiB per message, 30 messages a minute and 300 an hour per sender, 100 waiting per session. A message is marked as delivered when it is handed over, so one can be lost if the tool dies
at that moment; `mthop log` still has it.
