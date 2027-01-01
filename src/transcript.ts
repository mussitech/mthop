import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { UserError } from './errors.ts'
import { agyBrainDir } from './tools/agy.ts'
import { oneLine } from './text.ts'

/**
 * Copies a Claude Code conversation from one config directory into another, so that account can resume
 * it. The original stays where it is, and a copy that went its own way is never overwritten.
 */
export function copyTranscript(transcript: string, from: string, to: string): void {
  if (!existsSync(transcript)) {
    throw new UserError(`The conversation was never saved or was deleted: ${oneLine(transcript)}`)
  }
  // The path was reported by a hook, so make sure that it is what it should be.
  if (!isTranscriptOf(transcript, from)) {
    throw new UserError(`Not a conversation of this account: ${oneLine(transcript)}`)
  }
  const directory = join(to, 'projects', basename(dirname(transcript)))
  const target = join(directory, basename(transcript))
  if (target === transcript) return
  if (existsSync(target) && !isPrefix(target, transcript)) {
    throw new UserError(
      `The conversation continued separately in both accounts. Move this copy away first: ${oneLine(target)}`,
    )
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  copyFileSync(transcript, target)

  // Large tool results and subagent transcripts live in a directory named after the conversation.
  const extras = transcript.replace(/\.jsonl$/, '')
  if (extras !== transcript && existsSync(extras)) {
    cpSync(extras, target.replace(/\.jsonl$/, ''), { recursive: true })
  }
}

/** Whether the file is a saved conversation of this config directory. */
export function isTranscriptOf(transcript: string, home: string): boolean {
  const projects = join(home, 'projects')
  if (!existsSync(projects) || !existsSync(transcript)) return false
  const place = relative(realpathSync(projects), realpathSync(transcript))
  return /^(?!\.\.\/)[^/]+\/[^/]+\.jsonl$/.test(place)
}

/**
 * The file that has an agy conversation in full, next to a shortened one. Refused when anything
 * below agy's folder leads elsewhere, such as a symlink or an id with a path in it.
 */
export function agyTranscript(conversation: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(conversation)) throw new UserError('Invalid conversation id.')
  const brain = agyBrainDir()
  const place = [conversation, '.system_generated', 'logs', 'transcript_full.jsonl']
  const file = join(brain, ...place)
  if (!existsSync(file)) {
    throw new UserError(`The agy conversation was not found: ${oneLine(file)}`)
  }
  if (realpathSync(file) !== join(realpathSync(brain), ...place) || !statSync(file).isFile()) {
    throw new UserError(`Not an agy conversation file: ${oneLine(file)}`)
  }
  return file
}

/** Transcripts only grow, so an older copy is the beginning of the newer one. */
function isPrefix(older: string, newer: string): boolean {
  const beginning = readFileSync(older)
  return beginning.equals(readFileSync(newer).subarray(0, beginning.length))
}
