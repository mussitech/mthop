import { setTimeout as sleep } from 'node:timers/promises'
import type { Bus, Message } from './bus.ts'

const POLL_MS = 100

/**
 * Waits for the session's next messages. Returns none when another listener is
 * already waiting or when the session ended.
 */
export async function listen(bus: Bus, name: string): Promise<Message[]> {
  if (!bus.startListening(name, process.pid)) return []
  const { pid } = bus.session(name)
  for (;;) {
    // Looked up each time, because the session can be renamed while this waits.
    const session = bus.running(name, pid)
    if (!session) return []
    bus.remind(session.name)
    // A turn started at a limit fails, and would take the messages with it.
    const messages = session.limit === null ? bus.receive(session.name) : []
    if (messages.length > 0) return messages
    await sleep(POLL_MS)
  }
}
