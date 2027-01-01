/**
 * Wakes a waiting listener as soon as there is something for it. A ring is only a hint to look at
 * the bus: nothing travels over the socket, and a listener that hears none still looks in time.
 */
import {
  chmodSync,
  type FSWatcher,
  lstatSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  watch,
  type Stats,
} from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isAlive } from './process.ts'

const FOLDER = 'wake'
/** macOS holds 104 bytes with the final zero, and a longer path would be cut short silently. */
const MAX_PATH_BYTES = 103
const KNOCK_MS = 100

export interface Doorbell {
  /**
   * Resolves at a ring, at a change of the bus, or after `ms`. A ring that came since the last
   * call resolves it at once, so nothing committed between a look and this wait is missed.
   * Resolves false once the doorbell is closed, and then no further wait takes any time:
   * whoever waits in a loop must stop there.
   */
  wait(ms: number): Promise<boolean>
  /** Ends a pending wait, which resolves false, and leaves nothing that keeps the process alive. */
  close(): void
}

/** The one place that decides where a listener is reached. Null when it cannot be. */
function address(directory: string, pid: number): string | null {
  const path = join(directory, FOLDER, `${pid}.sock`)
  return Buffer.byteLength(path) > MAX_PATH_BYTES ? null : path
}

function entry(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

/** Tells a file from another one that later took its path. */
function identityOf(found: Stats): string {
  return `${found.ino}:${found.birthtimeMs}`
}

/** Whether the folder of the sockets is a real one of this user, and not a link elsewhere. */
function isOwnFolder(folder: string): boolean {
  const found = entry(folder)
  return found !== undefined && found.isDirectory() && found.uid === process.getuid?.()
}

function remove(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // Already gone, or not ours to remove.
  }
}

/** Connects and closes. Returns the code of the error, or null when someone answered. */
function knock(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect(path)
    const done = (code: string | null) => {
      socket.destroy()
      resolve(code)
    }
    socket.setTimeout(KNOCK_MS, () => {
      done('ETIMEDOUT')
    })
    socket.once('connect', () => {
      done(null)
    })
    socket.on('error', (error) => {
      done('code' in error ? String(error.code) : error.message)
    })
  })
}

/** A socket under this very pid is from an earlier process that had it, unless it answers. */
function isNoOther(pid: number): boolean {
  return pid === process.pid || !isAlive(pid)
}

/**
 * Removes the sockets that killed listeners left behind. Both signs are needed: a sandbox may
 * hide a live process, or refuse the connection for reasons of its own.
 */
async function sweep(folder: string): Promise<void> {
  for (const name of readdirSync(folder)) {
    const pid = Number(/^([1-9]\d*)\.sock$/.exec(name)?.[1])
    if (!pid || !isNoOther(pid)) continue
    const path = join(folder, name)
    const found = entry(path)
    if (!found?.isSocket() || (await knock(path)) !== 'ECONNREFUSED') continue
    // A new listener with this pid may have taken the path during the knock.
    const current = entry(path)
    if (current && identityOf(current) === identityOf(found) && isNoOther(pid)) remove(path)
  }
}

function serve(path: string, onRing: () => void): Promise<Server | undefined> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      // Whatever a caller sends is never read.
      socket.on('error', () => undefined)
      socket.destroy()
      onRing()
    })
    server.on('error', () => {
      resolve(undefined)
    })
    server.listen(path, () => {
      resolve(server)
    })
  })
}

/** This process's socket. Undefined where there can be none, such as in some sandboxes. */
async function openSocket(
  directory: string,
  onRing: () => void,
): Promise<(() => void) | undefined> {
  const path = address(directory, process.pid)
  if (!path) return undefined
  const folder = join(directory, FOLDER)
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (!isOwnFolder(folder)) return undefined
    chmodSync(folder, 0o700)
    await sweep(folder)
  } catch {
    return undefined
  }
  const server = await serve(path, onRing)
  if (!server) return undefined
  // Closing also removes the socket file. A process that is killed leaves it to the next sweep.
  const close = () => {
    server.close()
  }
  try {
    chmodSync(path, 0o600)
  } catch {
    close()
    return undefined
  }
  return close
}

/** Watches the file that every commit writes to, for senders that do not ring. */
function watchBus(directory: string, onChange: () => void) {
  const file = join(directory, 'bus.db-wal')
  let watcher: FSWatcher | undefined
  let watched: string | undefined
  return {
    /** Starts over when the file is another one by now. True when it started to watch. */
    follow(): boolean {
      const found = entry(file)
      const identity = found?.isFile() ? identityOf(found) : undefined
      if (identity === watched) return false
      watcher?.close()
      watcher = undefined
      watched = identity
      if (identity === undefined) return false
      try {
        const started = watch(file, onChange)
        started.on('error', () => {
          started.close()
        })
        watcher = started
        return true
      } catch {
        return false
      }
    },
    close(): void {
      watcher?.close()
    },
  }
}

/** Never fails: without a socket or a watch, `wait` still returns after its time. */
export async function openDoorbell(directory: string): Promise<Doorbell> {
  let rung = false
  let closed = false
  let wake: (() => void) | undefined
  const ringing = () => {
    if (wake) wake()
    else rung = true
  }
  const bus = watchBus(directory, ringing)
  bus.follow()
  const closeSocket = await openSocket(directory, ringing)
  return {
    wait(ms) {
      if (closed) return Promise.resolve(false)
      // What was committed before a new watch started would go unnoticed, so look right away.
      if (bus.follow()) rung = true
      if (rung) {
        rung = false
        return Promise.resolve(true)
      }
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer)
          wake = undefined
          resolve(!closed)
        }
        const timer = setTimeout(done, ms)
        wake = done
      })
    },
    close() {
      closed = true
      wake?.()
      bus.close()
      closeSocket?.()
    },
  }
}

/** The pid listening for a session, read without the means to change the bus. */
function listenerOf(directory: string, name: string): number | undefined {
  const db = new DatabaseSync(join(directory, 'bus.db'), { readOnly: true, timeout: KNOCK_MS })
  try {
    const row = db.prepare('SELECT listener_pid FROM sessions WHERE name = ?').get(name)
    const pid = row?.['listener_pid']
    return typeof pid === 'number' ? pid : undefined
  } finally {
    db.close()
  }
}

/**
 * Tells the listener of `recipient` to look at the bus. Call it after the message is committed.
 * Never fails: a listener that cannot be reached looks by itself.
 */
export async function ring(directory: string, recipient: string): Promise<void> {
  try {
    const pid = listenerOf(directory, recipient)
    if (pid === undefined) return
    const path = address(directory, pid)
    if (path && isOwnFolder(join(directory, FOLDER)) && entry(path)?.isSocket()) await knock(path)
  } catch {
    // The message is already on the bus.
  }
}
