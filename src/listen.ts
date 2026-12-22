import { setTimeout as sleep } from 'node:timers/promises'
import type { Bus, Message } from './bus.ts'

const POLL_MS = 100

/**
 * Waits for the session's next messages. Returns none when another listener is
 * already waiting or when the session ended.
 */
export async function listen(bus: Bus, name: string): Promise<Message[]> {
  if (!bus.startListening(name, process.pid)) return []
  while (bus.isOnline(name)) {
    bus.remind(name)
    // A turn started at a limit fails, and would take the messages with it.
    const messages = bus.session(name).limit === null ? bus.receive(name) : []
    if (messages.length > 0) return messages
    await sleep(POLL_MS)
  }
  return []
}
