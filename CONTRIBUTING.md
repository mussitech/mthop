# Contributing

```sh
npm install
npm run check   # types, lint, tests and build, the same as CI
npm link        # puts your build on PATH as `mthop`
```

Tests use stand-ins for the real tools, so they need no account.

| Path                | What is there                                      |
| ------------------- | -------------------------------------------------- |
| `src/bus.ts`        | The mailbox: sessions, messages, limits            |
| `src/private.ts`    | Where the data folder may be on Windows            |
| `src/files.ts`      | The names of what is kept in the data folder       |
| `src/listen.ts`     | Waiting for messages                               |
| `src/doorbell.ts`   | Waking a listener as soon as a message is sent     |
| `src/tools/`        | One adapter per tool: how to start it and wake it  |
| `src/login.ts`      | Adding accounts and signing in                     |
| `src/config.ts`     | The config file                                    |
| `src/accounts.ts`   | Finding accounts                                   |
| `src/transcript.ts` | Copying a conversation to another account          |
| `src/brief.ts`      | The brief of a conversation for another tool       |
| `src/run.ts`        | Starting and resuming a session                    |
| `src/terminal.ts`   | The tab's title and icon for agy                   |
| `src/monitor/`      | Live terminal dashboard, host health and telemetry |
| `src/update.ts`     | Checking npm and installing a newer release        |
| `src/cli.ts`        | Commands and output                                |

Two rules for changes: no runtime dependencies, and never weaken a tool's permission system on
the user's behalf.

The database has two rules, because an older mthop and other programs open the same bus. New tables,
and their triggers, go through the extensions list in `src/bus.ts`, never new columns: an older mthop
drops them when it starts a session. The schema version stays 5.

## Releasing

Set the version in `package.json`, merge it, and push the tag `v<version>`. The
[Publish](.github/workflows/publish.yml) workflow checks it and waits for a maintainer's approval before
it goes to npm.

## Wanted: a Codex adapter

What we know, from Codex CLI 0.169:

- `codex queue --thread <id or name> --message <text>` starts a turn in an idle interactive
  session. We saw the turn start, but not a completed answer, for lack of a working account.
- Codex background hooks do **not** wake an idle session, so the Claude Code approach will not work.
- Accounts can be separated with `CODEX_HOME`.

What is missing:

1. `src/tools/codex.ts`, and finding `CODEX_HOME` directories in `src/accounts.ts`.
2. Learning the thread id of the session that was just started. A `SessionStart` hook may provide
   it, but Codex asks the user to trust new hooks.
3. A process that listens on the bus and calls `codex queue`. The launcher lives as long as the
   session, so it is a good place for it.
