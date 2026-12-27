import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { visible } from './text.ts'

/** Room for a long summary and the recent exchanges, and still a small part of a context window. */
export const MAX_BRIEF_CHARS = 60_000

/** What Claude Code saves as a user's text without the user having typed it. */
const NOT_TYPED = /^(<(command-|local-command-|bash-|task-notification)|\[Request interrupted)/
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g

interface Turn {
  from: 'User' | 'Assistant'
  text: string
}

export interface Brief {
  text: string
  /** How many messages are in it, the summary aside. */
  messages: number
  summarized: boolean
}

function fields(value: unknown): Map<string, unknown> {
  return new Map<string, unknown>(typeof value === 'object' && value ? Object.entries(value) : [])
}

/** The text of a message, without its tool calls, tool results, thinking and images. */
function textOf(content: unknown): string {
  const blocks: unknown[] = Array.isArray(content) ? content : [{ type: 'text', text: content }]
  const texts = blocks.map((block) => {
    const { type, text } = Object.fromEntries(fields(block))
    return type === 'text' && typeof text === 'string' ? text : ''
  })
  return visible(texts.filter(Boolean).join('\n')).replace(REMINDER, '').trim()
}

/** What the user or the agent said in one line of a transcript, if anything. */
function turnOf(entry: Map<string, unknown>): Turn | undefined {
  if (entry.get('isSidechain') || entry.get('isMeta') || entry.get('isApiErrorMessage')) return
  // A message typed while the agent was busy is saved as an attachment.
  const queued = fields(entry.get('attachment'))
  const isQueued = queued.get('type') === 'queued_command'
  const type = isQueued ? 'user' : entry.get('type')
  if (type !== 'user' && type !== 'assistant') return
  const origin = fields((isQueued ? queued : entry).get('origin')).get('kind')
  if (origin !== undefined && origin !== 'human') return
  const text = textOf(isQueued ? queued.get('prompt') : fields(entry.get('message')).get('content'))
  if (text === '' || (type === 'user' && NOT_TYPED.test(text))) return
  return { from: type === 'user' ? 'User' : 'Assistant', text }
}

/** Keeps the beginning and the end: a summary names the goal first and the next step last. */
function cut(text: string, length: number): string {
  if (text.length <= length) return text
  const half = Math.floor(length / 2)
  return `${text.slice(0, half)}\n[... cut ...]\n${text.slice(-half)}`
}

/**
 * What another agent needs from a Claude Code conversation, made without a model: the last
 * compaction summary and what was said after it, the newest first to stay when it is too much.
 * Undefined when nothing was said. Read line by line, because transcripts get very large.
 */
export async function readBrief(transcript: string): Promise<Brief | undefined> {
  let summary = ''
  let turns: Turn[] = []
  let size = 0
  const lines = createInterface({ input: createReadStream(transcript), crlfDelay: Infinity })
  for await (const line of lines) {
    let entry: Map<string, unknown>
    try {
      entry = fields(JSON.parse(line))
    } catch {
      continue // A line that was only half written.
    }
    if (entry.get('isCompactSummary') && !entry.get('isSidechain')) {
      summary = textOf(fields(entry.get('message')).get('content'))
      turns = []
      size = 0
      continue
    }
    const turn = turnOf(entry)
    if (!turn) continue
    turns.push(turn)
    size += turn.text.length
    while (turns[0] && size - turns[0].text.length >= MAX_BRIEF_CHARS) {
      size -= turns[0].text.length
      turns.shift()
    }
  }

  const head = cut(summary, Math.max(MAX_BRIEF_CHARS / 2, MAX_BRIEF_CHARS - size))
  let room = MAX_BRIEF_CHARS - head.length
  const kept: string[] = []
  for (const { from, text } of turns.toReversed()) {
    if (text.length > room && kept.length > 0) break
    const part = cut(text, room)
    room -= part.length
    kept.unshift(`### ${from}\n\n${part}`)
  }
  if (head === '' && kept.length === 0) return undefined
  const sections = [
    ...(head ? [`## Summary of the earlier part\n\n${head}`] : []),
    ...(kept.length > 0 ? [`## Latest messages\n\n${kept.join('\n\n')}`] : []),
  ]
  return { text: sections.join('\n\n'), messages: kept.length, summarized: head !== '' }
}
