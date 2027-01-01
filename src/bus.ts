import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { UserError } from './errors.ts'
import { BUS_FILE, CONFIG_FILE, isOwnEntry } from './files.ts'
import type { DataFolder } from './private.ts'
import { isAlive, restartedSince } from './process.ts'
import { oneLine, visible } from './text.ts'

export const MAX_BODY_BYTES = 16 * 1024
export const MAX_MESSAGES_PER_MINUTE = 30
export const MAX_MESSAGES_PER_HOUR = 300
export const MAX_PENDING = 100
export const MAX_PER_DELIVERY = 20
/** Sender name of messages typed in a plain terminal, outside any session. */
export const TERMINAL = 'cli'

/** Sender name of the bus's own notices. */
export const SYSTEM = 'mthop'

/** Stands for every open session when used as a recipient. */
export const EVERYONE = 'all'

/**
 * The mailbox of the human. It has no row in `sessions`, and no session can take the name, because a
 * name cannot have an "@". Any process of this OS user can send under it, so it proves nothing.
 */
export const USER = '@user'

const RESERVED = [TERMINAL, SYSTEM, EVERYONE]

const BUSY_TIMEOUT_MS = 5000
const SQLITE_BUSY = 5

/** One entry per schema version. Released entries never change; new ones are added. */
const MIGRATIONS = [
  `
  CREATE TABLE sessions (
    name TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    cwd TEXT NOT NULL,
    pid INTEGER NOT NULL,
    listener_pid INTEGER
  ) STRICT;
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    body TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    delivered_at INTEGER
  ) STRICT;
  CREATE INDEX messages_pending ON messages (recipient) WHERE delivered_at IS NULL;
  CREATE INDEX messages_sent ON messages (sent_at);
`,
  `
  ALTER TABLE messages ADD COLUMN needs_reply INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN reply_to INTEGER;
`,
  `
  ALTER TABLE sessions ADD COLUMN agent TEXT;
  ALTER TABLE sessions ADD COLUMN conversation TEXT;
  ALTER TABLE sessions ADD COLUMN transcript TEXT;
  ALTER TABLE messages ADD COLUMN reply_by INTEGER;
  CREATE INDEX messages_questions ON messages (sender) WHERE reply_by IS NOT NULL;
  CREATE INDEX messages_replies ON messages (reply_to) WHERE reply_to IS NOT NULL;
`,
  `
  ALTER TABLE sessions ADD COLUMN used_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN last_text TEXT;
`,
  `
  ALTER TABLE sessions ADD COLUMN limit_text TEXT;
`,
]

/**
 * What a bus has besides its schema, created on every open where missing, so the schema version does
 * not change and an older mthop opens the same bus. Released entries never change; new ones are added.
 *
 * `renames` leads from each name a session had to the one it has now. Triggers keep it, because they
 * also run for an older mthop that renames, starts or forgets sessions without knowing the table.
 * Once a second session takes an old name, or the session it leads to is removed, `new_name` stays
 * NULL: the name leads nowhere for good. It is marked, not deleted, because mthop 0.1.7 removes a
 * session and puts it back when a resume fails, and the name must not become free for another.
 * An old name that leads somewhere is no session's name, and does not outlive that session.
 * A start that replaces a row of the same name does not fire the delete trigger.
 */
const EXTENSIONS = [
  `
  CREATE TABLE IF NOT EXISTS renames (
    old_name TEXT PRIMARY KEY,
    new_name TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS renames_new_name ON renames (new_name);
  CREATE TRIGGER IF NOT EXISTS renames_on_start AFTER INSERT ON sessions BEGIN
    UPDATE renames SET new_name = NULL WHERE old_name = NEW.name;
  END;
  CREATE TRIGGER IF NOT EXISTS renames_on_rename AFTER UPDATE OF name ON sessions
  WHEN OLD.name <> NEW.name BEGIN
    DELETE FROM renames WHERE old_name = NEW.name AND new_name = OLD.name;
    UPDATE renames SET new_name = NULL WHERE old_name = NEW.name;
    UPDATE renames SET new_name = NEW.name WHERE new_name = OLD.name;
    INSERT INTO renames (old_name, new_name) SELECT OLD.name, NEW.name
      WHERE NOT EXISTS (SELECT 1 FROM renames WHERE old_name = OLD.name);
  END;
  CREATE TRIGGER IF NOT EXISTS renames_on_removal AFTER DELETE ON sessions BEGIN
    UPDATE renames SET new_name = NULL WHERE new_name = OLD.name;
  END;
`,
]

export interface Session {
  name: string
  account: string
  cwd: string
  /** Pid of the launcher while the agent runs, or 0 once it ended. */
  pid: number
  /** Agent the tool was started with. */
  agent: string | null
  /** The tool's own id for the conversation, once known. */
  conversation: string | null
  /** File the tool saves the conversation in, when it says so. */
  transcript: string | null
  /** What the tool said when it stopped at a usage or rate limit. Null when it is not stopped. */
  limit: string | null
}

export interface Peer extends Session {
  /**
   * Last recorded use: when the session was started, finished a turn or was closed. A launcher
   * that was killed records no close, so the session may have been used after this.
   */
  usedAt: number
  /** The beginning of the last thing the agent said, on one line. */
  lastText: string | null
  /**
   * `listening` gets messages at once; `online` gets them when it listens again; `limited` stopped
   * at a limit and gets them when it continues.
   */
  status: 'listening' | 'online' | 'limited' | 'offline'
}

export interface Message {
  id: number
  sender: string
  recipient: string
  body: string
  needsReply: boolean
  /** Id of the message this one answers. */
  replyTo: number | null
  sentAt: number
  deliveredAt: number | null
}

/** A message with the time by which its sender expects the reply. */
export interface Letter extends Message {
  replyBy: number | null
}

/** Whether its reader is still told to answer: a closed question no longer is. */
export function awaitsReply({ needsReply, replyBy }: Letter): boolean {
  return needsReply && replyBy !== null
}

/** What one `closeQuestions` call did. */
export interface Closing {
  closed: number[]
  /** Answered or closed before the call. */
  already: number[]
  /** Askers that got a notice, to be woken. */
  told: string[]
}

/** How a message relates to a reply: it wants one by a time, or it is one. */
interface ReplyLink {
  replyBy?: number
  replyTo?: number
}

type Row = Record<string, SQLOutputValue>

function text(row: Row, column: string): string {
  const value = row[column]
  if (typeof value !== 'string') throw new TypeError(`${column} is not text`)
  return value
}

function integer(row: Row, column: string): number {
  const value = row[column]
  if (typeof value !== 'number') throw new TypeError(`${column} is not an integer`)
  return value
}

function optionalText(row: Row, column: string): string | null {
  return row[column] === null ? null : text(row, column)
}

function toSession(row: Row): Session {
  return {
    name: text(row, 'name'),
    account: text(row, 'account'),
    cwd: text(row, 'cwd'),
    pid: integer(row, 'pid'),
    agent: optionalText(row, 'agent'),
    conversation: optionalText(row, 'conversation'),
    transcript: optionalText(row, 'transcript'),
    limit: optionalText(row, 'limit_text'),
  }
}

function isRunning(row: Row): boolean {
  const pid = integer(row, 'pid')
  return pid > 0 && isAlive(pid) && !restartedSince(integer(row, 'used_at'))
}

function status(row: Row, listening: boolean): Peer['status'] {
  if (!isRunning(row)) return 'offline'
  if (row['limit_text'] !== null) return 'limited'
  return listening ? 'listening' : 'online'
}

function toMessage(row: Row): Message {
  return {
    id: integer(row, 'id'),
    sender: text(row, 'sender'),
    recipient: text(row, 'recipient'),
    body: text(row, 'body'),
    needsReply: integer(row, 'needs_reply') === 1,
    replyTo: row['reply_to'] === null ? null : integer(row, 'reply_to'),
    sentAt: integer(row, 'sent_at'),
    deliveredAt: row['delivered_at'] === null ? null : integer(row, 'delivered_at'),
  }
}

function toLetter(row: Row): Letter {
  const replyBy = row['reply_by'] === null ? null : integer(row, 'reply_by')
  return { ...toMessage(row), replyBy }
}

/** For a name that no session has yet, pass it in lower case as `reserved`: "All" is refused too. */
export function assertValidName(name: string, reserved = name): void {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name) || RESERVED.includes(reserved)) {
    throw new UserError(
      `Invalid session name "${oneLine(name)}": use up to 64 letters, digits, ".", "_" or "-" (${RESERVED.join(', ')} are reserved).`,
    )
  }
}

/** The closest valid session name to some text, or an empty string when nothing is left of it. */
export function toName(text: string, maxLength = 64): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^[^a-z0-9]+/i, '')
    .slice(0, maxLength)
    .replace(/-+$/, '')
}

/** Unlike other statements, switching the journal mode reports busy without waiting. */
function useWriteAheadLog(db: DatabaseSync): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
      return
    } catch (error) {
      const busy = error instanceof Error && 'errcode' in error && error.errcode === SQLITE_BUSY
      if (!busy || Date.now() >= deadline) throw error
      Atomics.wait(pause, 0, 0, 10)
    }
  }
}

/** The shared mailbox: one SQLite file that every session on the machine opens directly. */
export class Bus {
  readonly #db: DatabaseSync
  /** Where the bus is, for what else is kept beside it. */
  readonly folder: DataFolder

  constructor(dataFolder: DataFolder) {
    this.folder = dataFolder
    const folder = dataFolder.path
    const file = join(folder, BUS_FILE)
    // A folder with only what mthop writes is its own, also without the bus or the config: both may
    // have been deleted by hand, and another first run may be creating them right now. Anything else
    // there needs one of the two. List first, then look for them: whatever was in the listing
    // because another process is making the bus came after the file looked for.
    const inUse = existsSync(folder) && !readdirSync(folder).every(isOwnEntry)
    if (inUse && !existsSync(file) && !existsSync(join(folder, CONFIG_FILE))) {
      throw new UserError(`${oneLine(folder)} belongs to something else. Change MTHOP_HOME.`)
    }
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    chmodSync(folder, 0o700)
    // SQLite gives its side files the mode of the main one.
    closeSync(openSync(file, 'a', 0o600))
    chmodSync(file, 0o600)
    this.#db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS })
    useWriteAheadLog(this.#db)
    this.#transaction(() => {
      const version = integer(this.#get('PRAGMA user_version') ?? {}, 'user_version')
      if (version > MIGRATIONS.length) {
        throw new UserError('The bus was created by a newer mthop. Update this one.')
      }
      for (const migration of MIGRATIONS.slice(version)) this.#db.exec(migration)
      this.#db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`)
      for (const extension of EXTENSIONS) this.#db.exec(extension)
    })
  }

  close(): void {
    this.#db.close()
  }

  /**
   * Returns how to put back what the name held, closed, for a session whose tool could not start or,
   * with `ran`, closed before it reported a conversation. A tool that ran counts as a use. It says
   * whether it did: not when another launcher has the name by now. With `ran`, also not when a
   * conversation arrived, when there was none to put back, or when a message was sent under the name
   * since: its reply belongs to no earlier conversation. Messages are not touched.
   */
  register(session: Session): (ran: boolean) => boolean {
    const { previous, lastMessage } = this.#transaction(() => {
      const row = this.#get('SELECT * FROM sessions WHERE name = ?', session.name)
      // A session made before reserved names ignored case still opens under its name.
      assertValidName(session.name, row ? session.name : session.name.toLowerCase())
      if (this.isOnline(session.name)) {
        throw new UserError(`A session named "${session.name}" is already running.`)
      }
      // Ids only grow, so unlike a time they tell exactly what was sent from here on.
      const newest = this.#get('SELECT coalesce(max(id), 0) AS id FROM messages')
      this.#db
        .prepare(
          'INSERT OR REPLACE INTO sessions (name, account, cwd, pid, agent, conversation, transcript, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          session.name,
          session.account,
          session.cwd,
          session.pid,
          session.agent,
          session.conversation,
          session.transcript,
          Date.now(),
        )
      return { previous: row, lastMessage: integer(newest ?? {}, 'id') }
    })
    return (ran) => this.#restore(session, previous, lastMessage, ran)
  }

  #restore(
    { name, pid }: Session,
    previous: Row | undefined,
    lastMessage: number,
    ran: boolean,
  ): boolean {
    return this.#transaction(() => {
      const held = 'SELECT conversation FROM sessions WHERE name = ? AND pid = ?'
      const row = this.#get(held, name, pid)
      if (!row) return false
      if (ran) {
        if (row['conversation'] !== null) return false
        if (!previous || previous['conversation'] === null) return false
        const sent = 'SELECT 1 FROM messages WHERE id > ? AND sender = ?'
        if (this.#get(sent, lastMessage, name)) return false
      }
      if (!previous) {
        this.#db.prepare('DELETE FROM sessions WHERE name = ?').run(name)
        return true
      }
      // It was not running. Its old pid may be this launcher's by now, which would show it online.
      const closed = {
        ...previous,
        pid: 0,
        listener_pid: null,
        ...(ran && { used_at: Date.now() }),
      }
      // Replacing fires no delete trigger, so the old names that lead here stay.
      const columns = Object.keys(closed)
      const slots = columns.map(() => '?').join(', ')
      this.#db
        .prepare(`INSERT OR REPLACE INTO sessions (${columns.join(', ')}) VALUES (${slots})`)
        .run(...Object.values(closed))
      return true
    })
  }

  /** Marks a session as closed, when `pid` is still the one running it. */
  end(name: string, pid: number): void {
    this.#db
      .prepare(
        'UPDATE sessions SET pid = 0, listener_pid = NULL, used_at = ? WHERE name = ? AND pid = ?',
      )
      .run(Date.now(), name, pid)
  }

  /** Gives a session another name, and moves its messages along so that replies still arrive. */
  rename(from: string, to: string): void {
    assertValidName(to, to.toLowerCase())
    this.#transaction(() => {
      this.session(from)
      if (from === to) return
      if (this.isOnline(to) || this.hasConversation(to)) {
        throw new UserError(`There is already a session named "${to}".`)
      }
      this.#db.prepare('DELETE FROM sessions WHERE name = ?').run(to)
      this.#db.prepare('UPDATE sessions SET name = ? WHERE name = ?').run(to, from)
      this.#db.prepare('UPDATE messages SET sender = ? WHERE sender = ?').run(to, from)
      this.#db.prepare('UPDATE messages SET recipient = ? WHERE recipient = ?').run(to, from)
    })
  }

  /**
   * Removes closed sessions from the list, all of them or none, and returns how many messages
   * were dropped undelivered for each. Those who asked one and got no answer are told. Past
   * messages stay in the history under a name that no session can take, so that a new session
   * with the name inherits nothing. A session used at or after `usedBefore` is not removed.
   */
  forget(names: string[], usedBefore = Infinity): { name: string; dropped: number }[] {
    return this.#transaction(() => {
      const unique = [...new Set(names)]
      for (const name of unique) {
        const row = this.#get('SELECT pid, used_at FROM sessions WHERE name = ?', name)
        if (!row) {
          throw new UserError(
            `${this.#unknown(name)}. Nothing was removed. Run "mthop peers" to list them.`,
          )
        }
        if (isRunning(row)) {
          const pid = integer(row, 'pid')
          throw new UserError(
            `"${name}" is still running (pid ${pid}). Close it first. Nothing was removed.`,
          )
        }
        if (integer(row, 'used_at') >= usedBefore) {
          throw new UserError(`"${name}" was used since it was listed. Nothing was removed.`)
        }
      }
      return unique.map((name) => ({ name, dropped: this.#forgetOne(name, unique) }))
    })
  }

  /** Part of the transaction of `forget`, which removes all of `leaving`. */
  #forgetOne(name: string, leaving: string[]): number {
    // Only an answer of its own counts: a notice of the bus may have promised a late one.
    const unanswered = this.#db.prepare(
      `SELECT id, sender FROM messages AS question WHERE recipient = ? AND reply_by IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM messages WHERE reply_to = question.id AND sender = ?)`,
    )
    const waiting = unanswered
      .all(name, name)
      .map((row) => ({ asker: text(row, 'sender'), id: integer(row, 'id') }))
      .filter(({ asker }) => !leaving.includes(asker))
    this.#tellAskers(
      waiting,
      (ids) => `"${name}" was removed from mthop, so no reply will come to ${ids}.`,
    )
    const { changes } = this.#db
      .prepare('DELETE FROM messages WHERE recipient = ? AND delivered_at IS NULL')
      .run(name)
    const former = `${name} (forgotten)`
    // One notice covers every question, so none of them may be reminded about later.
    this.#db
      .prepare('UPDATE messages SET recipient = ?, reply_by = NULL WHERE recipient = ?')
      .run(former, name)
    // What it sent is still delivered, but no longer asks for a reply that could not arrive.
    this.#db
      .prepare(
        `UPDATE messages SET sender = ?, reply_by = NULL,
         needs_reply = iif(delivered_at IS NULL, 0, needs_reply) WHERE sender = ?`,
      )
      .run(former, name)
    this.#db.prepare('DELETE FROM sessions WHERE name = ?').run(name)
    return Number(changes)
  }

  /**
   * One notice of the bus to each asker that still exists, about all of its `questions`. Returns
   * those told. Part of the caller's transaction.
   */
  #tellAskers(questions: { asker: string; id: number }[], body: (ids: string) => string): string[] {
    const byAsker = new Map<string, [number, ...number[]]>()
    for (const { asker, id } of questions) {
      const ids = byAsker.get(asker)
      if (ids) ids.push(id)
      else byAsker.set(asker, [id])
    }
    const told: string[] = []
    for (const [asker, ids] of byAsker) {
      if (asker !== USER && !this.#get('SELECT 1 FROM sessions WHERE name = ?', asker)) continue
      this.#insert(SYSTEM, asker, body(ids.map((id) => `#${id}`).join(', ')), { replyTo: ids[0] })
      told.push(asker)
    }
    return told
  }

  /**
   * The open questions, oldest first: a reply is expected and none came. With `asker`, only those
   * it asked. A notice of the bus answers nothing.
   */
  openQuestions(asker?: string): Letter[] {
    return this.#db
      .prepare(
        `SELECT * FROM messages AS question WHERE needs_reply = 1 AND reply_by IS NOT NULL
         AND sender = coalesce(?, sender)
         AND NOT EXISTS (SELECT 1 FROM messages WHERE reply_to = question.id AND sender <> ?)
         ORDER BY id`,
      )
      .all(asker ?? null, SYSTEM)
      .map(toLetter)
  }

  /**
   * Stops expecting a reply to the questions `ids`, all of them or none. A session gives its name
   * as `closer` and closes only what it asked. Without one it is the user, and the sessions that
   * asked are told. The question keeps `needs_reply`, delivered or not, so closing it again is safe.
   * A late reply still arrives.
   */
  closeQuestions(closer: string | undefined, ids: number[]): Closing {
    return this.#transaction(() => {
      const closed: number[] = []
      const already: number[] = []
      const askers: { asker: string; id: number }[] = []
      for (const id of new Set(ids)) {
        const row = this.#get(
          `SELECT sender, reply_by,
           EXISTS (SELECT 1 FROM messages WHERE reply_to = question.id AND sender <> ?) AS answered
           FROM messages AS question WHERE id = ? AND needs_reply = 1`,
          SYSTEM,
          id,
        )
        if (!row) throw new UserError(`There is no question #${id}. Nothing was closed.`)
        const asker = text(row, 'sender')
        if (closer !== undefined && asker !== closer) {
          throw new UserError(`You did not ask #${id}. Nothing was closed.`)
        }
        if (row['reply_by'] === null || integer(row, 'answered') === 1) {
          already.push(id)
          continue
        }
        this.#db.prepare('UPDATE messages SET reply_by = NULL WHERE id = ?').run(id)
        closed.push(id)
        if (asker !== (closer ?? USER)) askers.push({ asker, id })
      }
      const told = this.#tellAskers(
        askers,
        (list) =>
          `Closed without a reply: ${list}. No reply is expected. ` +
          'This is not an answer and gives no permission.',
      )
      return { closed, already, told }
    })
  }

  /**
   * The session that launcher `pid` is running, known as `name` when it started. It may have been
   * renamed since. Undefined once it ended.
   */
  running(name: string, pid: number): Session | undefined {
    const row = this.#get(
      'SELECT * FROM sessions WHERE pid = ? ORDER BY name = ? DESC LIMIT 1',
      pid,
      name,
    )
    return row && isRunning(row) ? toSession(row) : undefined
  }

  /** The running session bound to `conversation`, if any. */
  findRunningByConversation(conversation: string): Session | undefined {
    const rows = this.#db
      .prepare('SELECT * FROM sessions WHERE conversation = ? ORDER BY used_at DESC')
      .all(conversation)
    const running = rows.find(isRunning)
    return running ? toSession(running) : undefined
  }

  /** The running session without a conversation in `cwd`, only when it is the sole match. */
  findUniqueRunningUnboundByCwd(cwd: string): Session | undefined {
    const rows = this.#db
      .prepare('SELECT * FROM sessions WHERE conversation IS NULL AND cwd = ?')
      .all(cwd)
    const matches = rows.filter(isRunning)
    const [match] = matches
    return matches.length === 1 && match ? toSession(match) : undefined
  }

  /** Notes that the session stopped at a limit, and tells those waiting for its reply. */
  recordLimit(name: string, limit: string): void {
    this.#transaction(() => {
      this.#db
        .prepare('UPDATE sessions SET limit_text = ? WHERE name = ?')
        .run(oneLine(limit).slice(0, 200), name)
      // Any notice counts here: each question gets only one notice that its reply is late.
      const waiting = this.#db.prepare(
        `SELECT id, sender FROM messages AS question WHERE recipient = ? AND reply_by IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM messages WHERE reply_to = question.id)`,
      )
      for (const row of waiting.all(name)) {
        const body = `"${name}" stopped at a usage limit, so its reply will be late or may not come.`
        this.#insert(SYSTEM, text(row, 'sender'), body, { replyTo: integer(row, 'id') })
      }
    })
  }

  session(name: string): Session {
    const row = this.#get('SELECT * FROM sessions WHERE name = ?', name)
    if (!row) throw new UserError(`${this.#unknown(name)}. Run "mthop peers" to list them.`)
    return toSession(row)
  }

  /**
   * Whether `name` is an old name, or old names lead to it. A new session must not get such a name
   * unasked, because it would receive what is sent to an earlier one.
   */
  isInRenames(name: string): boolean {
    const sql = 'SELECT 1 FROM renames WHERE old_name = ? OR new_name = ?'
    return this.#get(sql, name, name) !== undefined
  }

  /**
   * The current name of the session once called `name`, or null when the name is marked.
   * Undefined when it is no old name, or a session has it now.
   */
  #renamed(name: string): string | null | undefined {
    const row = this.#get(
      `SELECT new_name FROM renames WHERE old_name = ?
       AND NOT EXISTS (SELECT 1 FROM sessions WHERE name = ?)`,
      name,
      name,
    )
    return row && optionalText(row, 'new_name')
  }

  /** Only messages follow an old name. Everything else says the new one, and does nothing. */
  #unknown(name: string): string {
    const current = this.#renamed(name)
    let why = ''
    if (current === null) {
      why = ': more than one session has used that name, or the one it led to was removed'
    } else if (current !== undefined) why = `: it was renamed to "${oneLine(current)}"`
    return `No session named "${oneLine(name)}"${why}`
  }

  /**
   * Remembers which conversation the session is in, so that it can be resumed. With `launcher`,
   * only while that launcher still has the session.
   */
  recordConversation(
    name: string,
    conversation: string,
    transcript: string | null,
    lastText?: string,
    launcher?: number,
  ): void {
    // Passed back to the tool as an argument later, so it must not look like an option.
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(conversation)) throw new UserError('Invalid conversation id.')
    const summary = lastText && oneLine(lastText).slice(0, 200)
    this.#db
      .prepare(
        'UPDATE sessions SET limit_text = NULL, conversation = ?, transcript = ?, used_at = ?, last_text = coalesce(?, last_text) WHERE name = ? AND pid = coalesce(?, pid)',
      )
      .run(conversation, transcript, Date.now(), summary || null, name, launcher ?? null)
  }

  /** Whether starting a new session under this name would replace a saved conversation. */
  hasConversation(name: string): boolean {
    const row = this.#get('SELECT conversation FROM sessions WHERE name = ?', name)
    return row !== undefined && row['conversation'] !== null
  }

  isOnline(name: string): boolean {
    const row = this.#get('SELECT pid, used_at FROM sessions WHERE name = ?', name)
    return row !== undefined && isRunning(row)
  }

  peers(): Peer[] {
    const rows = this.#db.prepare('SELECT * FROM sessions ORDER BY name').all()
    return rows.map((row) => {
      const session = toSession(row)
      const listening = row['listener_pid'] !== null && isAlive(integer(row, 'listener_pid'))
      return {
        ...session,
        usedAt: integer(row, 'used_at'),
        lastText: optionalText(row, 'last_text'),
        status: status(row, listening),
      }
    })
  }

  /** Sends a message whose recipient is told to reply, and reminds the sender after `withinMs`. */
  ask(sender: string, recipient: string, body: string, withinMs: number): Message {
    if (sender === TERMINAL) {
      throw new UserError('Only a session can ask, because a terminal cannot receive the reply.')
    }
    return this.#post(sender, recipient, body, { replyBy: Date.now() + withinMs })
  }

  /** Answers a message that `sender` received. */
  reply(sender: string, id: number, body: string): Message {
    const row = this.#get('SELECT * FROM messages WHERE id = ? AND recipient = ?', id, sender)
    if (!row) throw new UserError(`You have not received a message #${id}.`)
    const recipient = text(row, 'sender')
    if (recipient === TERMINAL) {
      throw new UserError(`Message #${id} came from a terminal. Answer in your own session.`)
    }
    return this.#post(sender, recipient, body, { replyTo: id })
  }

  send(sender: string, recipient: string, body: string): Message {
    return this.#post(sender, recipient, body)
  }

  /** Tells `name`, once per question, that an answer it asked for is late. */
  remind(name: string): void {
    // Any notice counts here: each question gets only one notice that its reply is late.
    const overdue = this.#db.prepare(
      `SELECT id, recipient FROM messages AS question WHERE sender = ? AND reply_by < ?
       AND NOT EXISTS (SELECT 1 FROM messages WHERE reply_to = question.id)`,
    )
    if (!overdue.get(name, Date.now())) return
    this.#transaction(() => {
      for (const row of overdue.all(name, Date.now())) {
        const peer = text(row, 'recipient')
        let state = this.isOnline(peer) ? 'It is still online.' : 'It is offline.'
        // A person has no process to be online or offline.
        if (peer === USER) state = 'Your user may not have seen the question.'
        const id = integer(row, 'id')
        const stop = name === USER ? '' : ` To stop waiting: mthop close ${id}`
        const body = `"${peer}" has not replied yet. ${state}${stop}`
        this.#insert(SYSTEM, name, body, { replyTo: id })
      }
    })
  }

  /** Reaches a renamed session by its old name too: the message returned has the current one. */
  #post(sender: string, address: string, rawBody: string, link: ReplyLink = {}): Message {
    const body = visible(rawBody).trim()
    if (body === '') throw new UserError('The message is empty.')
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      throw new UserError(
        `The message is over ${MAX_BODY_BYTES / 1024} KiB. Write it to a file and send the path.`,
      )
    }
    return this.#transaction(() => {
      const recipient = this.#renamed(address) ?? address
      if (sender === recipient) throw new UserError('A session cannot message itself.')
      if (recipient !== USER && !this.#get('SELECT 1 FROM sessions WHERE name = ?', recipient)) {
        throw new UserError(`${this.#unknown(recipient)}. Run "mthop peers" to list them.`)
      }
      const hasNoRow = sender === TERMINAL || sender === USER
      if (!hasNoRow && !this.#get('SELECT 1 FROM sessions WHERE name = ?', sender)) {
        throw new UserError('MTHOP_SESSION does not name a session on the bus.')
      }
      this.#checkLimit(sender, 60_000, MAX_MESSAGES_PER_MINUTE, 'in a minute')
      this.#checkLimit(sender, 3_600_000, MAX_MESSAGES_PER_HOUR, 'in an hour')
      // Notices of the bus do not fill the user's mailbox. No sender is empty.
      const pending = this.#get(
        'SELECT count(*) AS total FROM messages WHERE recipient = ? AND delivered_at IS NULL AND sender <> ?',
        recipient,
        recipient === USER ? SYSTEM : '',
      )
      if (integer(pending ?? {}, 'total') >= MAX_PENDING) {
        const next = recipient === USER ? 'Tell your user here instead.' : 'Let it read them first.'
        throw new UserError(`"${recipient}" has ${MAX_PENDING} messages waiting. ${next}`)
      }
      return this.#insert(sender, recipient, body, link)
    })
  }

  #checkLimit(sender: string, periodMs: number, limit: number, period: string): void {
    const sent = this.#get(
      'SELECT count(*) AS total FROM messages WHERE sender = ? AND sent_at > ?',
      sender,
      Date.now() - periodMs,
    )
    if (integer(sent ?? {}, 'total') >= limit) {
      throw new UserError(`"${sender}" sent ${limit} messages ${period}. Wait before sending more.`)
    }
  }

  #insert(sender: string, recipient: string, body: string, link: ReplyLink): Message {
    const { replyBy = null, replyTo = null } = link
    const row = this.#get(
      'INSERT INTO messages (sender, recipient, body, sent_at, needs_reply, reply_by, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *',
      sender,
      recipient,
      body,
      Date.now(),
      replyBy === null ? 0 : 1,
      replyBy,
      replyTo,
    )
    return toMessage(row ?? {})
  }

  /** The pid noted as waiting for the session's messages, if any. It may have ended since. */
  listener(name: string): number | undefined {
    const pid = this.#get('SELECT listener_pid FROM sessions WHERE name = ?', name)?.[
      'listener_pid'
    ]
    return typeof pid === 'number' ? pid : undefined
  }

  /** Makes `pid` the session's only listener. False when a live one already exists. */
  startListening(name: string, pid: number): boolean {
    return this.#transaction(() => {
      const row = this.#get('SELECT listener_pid FROM sessions WHERE name = ?', name)
      if (!row) throw new UserError(`${this.#unknown(name)}.`)
      if (row['listener_pid'] !== null && isAlive(integer(row, 'listener_pid'))) return false
      this.#db.prepare('UPDATE sessions SET listener_pid = ? WHERE name = ?').run(pid, name)
      return true
    })
  }

  /** Takes the oldest pending messages. Taking any also ends the listener's turn, atomically. */
  receive(name: string): Letter[] {
    if (!this.#get('SELECT 1 FROM messages WHERE recipient = ? AND delivered_at IS NULL', name)) {
      return []
    }
    return this.#transaction(() => {
      const rows = this.#db
        .prepare(
          `UPDATE messages SET delivered_at = ? WHERE id IN (
             SELECT id FROM messages WHERE recipient = ? AND delivered_at IS NULL ORDER BY id LIMIT ?
           ) RETURNING *`,
        )
        .all(Date.now(), name, MAX_PER_DELIVERY)
      this.#db.prepare('UPDATE sessions SET listener_pid = NULL WHERE name = ?').run(name)
      return rows.map(toLetter).sort((a, b) => a.id - b.id)
    })
  }

  /**
   * What was sent to the user, oldest first. `new` takes what was not delivered yet and marks it
   * delivered, in one statement, so that of two readers only one gets each message. `peek` shows the
   * same and marks nothing. `unanswered` shows every question without a reply, read or not, and
   * marks nothing. Overdue notices for the user's own questions are added first, because no listener
   * does it for a person.
   */
  inbox(view: 'new' | 'peek' | 'unanswered'): Letter[] {
    this.remind(USER)
    if (view === 'new') {
      return this.#db
        .prepare(
          'UPDATE messages SET delivered_at = ? WHERE recipient = ? AND delivered_at IS NULL RETURNING *',
        )
        .all(Date.now(), USER)
        .map(toLetter)
        .sort((a, b) => a.id - b.id)
    }
    if (view === 'peek') {
      return this.#db
        .prepare('SELECT * FROM messages WHERE recipient = ? AND delivered_at IS NULL ORDER BY id')
        .all(USER)
        .map(toLetter)
    }
    // A notice of the bus answers nothing, so only a reply of the user counts.
    return this.#db
      .prepare(
        `SELECT * FROM messages AS question WHERE recipient = ? AND reply_by IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM messages WHERE reply_to = question.id AND sender = ?)
         ORDER BY id`,
      )
      .all(USER, USER)
      .map(toLetter)
  }

  /**
   * Marks as delivered those of `ids` that are new in the user's mailbox, in one statement, and
   * returns them, oldest first. The others are left alone.
   */
  markRead(ids: number[]): number[] {
    return this.#db
      .prepare(
        `UPDATE messages SET delivered_at = ? WHERE recipient = ? AND delivered_at IS NULL
         AND id IN (SELECT value FROM json_each(?)) RETURNING id`,
      )
      .all(Date.now(), USER, JSON.stringify(ids))
      .map((row) => integer(row, 'id'))
      .sort((a, b) => a - b)
  }

  /** Puts back as new what `inbox` took for a reader that then could not be given it. */
  markUnread(ids: number[]): void {
    this.#db
      .prepare(
        `UPDATE messages SET delivered_at = NULL WHERE recipient = ?
         AND id IN (SELECT value FROM json_each(?))`,
      )
      .run(USER, JSON.stringify(ids))
  }

  /** Counts pending undelivered messages per recipient and overdue unanswered asks per sender. */
  monitorStats(now = Date.now()): Map<string, { pending: number; overdueAsks: number }> {
    const stats = new Map<string, { pending: number; overdueAsks: number }>()
    const ensure = (name: string) => {
      let entry = stats.get(name)
      if (!entry) {
        entry = { pending: 0, overdueAsks: 0 }
        stats.set(name, entry)
      }
      return entry
    }
    const pendingRows = this.#db
      .prepare(
        'SELECT recipient, count(*) AS total FROM messages WHERE delivered_at IS NULL GROUP BY recipient',
      )
      .all()
    for (const row of pendingRows) {
      ensure(text(row, 'recipient')).pending = integer(row, 'total')
    }
    const overdueRows = this.#db
      .prepare(
        `SELECT sender, count(*) AS total FROM messages AS question
         WHERE reply_by IS NOT NULL AND reply_by < ?
           AND NOT EXISTS (SELECT 1 FROM messages WHERE reply_to = question.id AND sender <> ?)
         GROUP BY sender`,
      )
      .all(now, SYSTEM)
    for (const row of overdueRows) {
      ensure(text(row, 'sender')).overdueAsks = integer(row, 'total')
    }
    return stats
  }

  /** The latest messages, oldest first. */
  history(limit: number): Message[] {
    const rows = this.#db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT ?').all(limit)
    return rows.map(toMessage).reverse()
  }

  #get(sql: string, ...params: (string | number | null)[]): Row | undefined {
    return this.#db.prepare(sql).get(...params)
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }
}
