import { setTimeout as sleep } from 'node:timers/promises'
import type { Bus, Message } from './bus.ts'
import { type Doorbell, openDoorbell } from './doorbell.ts'

const POLL_MS = 100
/** With a doorbell, how often to look anyway: a ring can be missed, and reminders come due. */
const CHECK_MS = 1000

/**
 * Waits for the session's next messages. Returns none when another listener is
 * already waiting or when the session ended. Given the data folder of the bus, it
 * wakes as soon as a message is committed instead of polling.
 */
export async function listen(bus: Bus, name: string, directory?: string): Promise<Message[]> {
  if (!bus.startListening(name, process.pid)) return []
  const { pid } = bus.session(name)
  // Opened before the first look, so that nothing committed after that look goes unheard.
  const doorbell = directory === undefined ? undefined : await openDoorbell(directory)
  try {
    return await waitForMessages(bus, name, pid, doorbell)
  } finally {
    doorbell?.close()
  }
}

async function waitForMessages(
  bus: Bus,
  name: string,
  pid: number,
  doorbell: Doorbell | undefined,
): Promise<Message[]> {
  for (;;) {
    // Looked up each time, because the session can be renamed while this waits.
    const session = bus.running(name, pid)
    if (!session) return []
    bus.remind(session.name)
    // A turn started at a limit fails, and would take the messages with it.
    const messages = session.limit === null ? bus.receive(session.name) : []
    if (messages.length > 0) return messages
    if (!doorbell) await sleep(POLL_MS)
    else if (!(await doorbell.wait(CHECK_MS))) return []
  }
}
