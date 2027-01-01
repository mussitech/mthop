import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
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
  // There is no relative way to another drive, so that path stays absolute.
  if (isAbsolute(place)) return false
  const [project = '', file = '', ...deeper] = place.split(sep)
  return deeper.length === 0 && project !== '' && project !== '..' && /.\.jsonl$/.test(file)
}

/**
 * Opens a file once, so that what was checked is what gets read. Undefined when the path is a link,
 * is not a file, fails the check, or no longer names what was opened.
 */
function openChecked(file: string, isExpected: () => boolean): number | undefined {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants
  let descriptor: number
  try {
    descriptor = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch {
    return undefined
  }
  let accepted = false
  try {
    const opened = fstatSync(descriptor, { bigint: true })
    if (opened.isFile() && isExpected()) {
      const named = lstatSync(file, { bigint: true, throwIfNoEntry: false })
      accepted = named?.dev === opened.dev && named.ino === opened.ino
    }
  } finally {
    if (!accepted) closeSync(descriptor)
  }
  return accepted ? descriptor : undefined
}

/** Opens a saved conversation of one of these config directories, for reading. */
export function openTranscript(transcript: string, homes: string[]): number | undefined {
  if (!existsSync(transcript)) return undefined
  const file = realpathSync(transcript)
  return openChecked(file, () => homes.some((home) => isTranscriptOf(file, home)))
}

/**
 * Opens the file that has an agy conversation in full, next to a shortened one. Refused when anything
 * below agy's folder leads elsewhere, such as a symlink or an id with a path in it.
 */
export function openAgyTranscript(conversation: string): { file: string; descriptor: number } {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(conversation)) throw new UserError('Invalid conversation id.')
  const brain = agyBrainDir()
  const place = [conversation, '.system_generated', 'logs', 'transcript_full.jsonl']
  const file = join(brain, ...place)
  if (!existsSync(file)) {
    throw new UserError(`The agy conversation was not found: ${oneLine(file)}`)
  }
  const expected = () => realpathSync(file) === join(realpathSync(brain), ...place)
  const descriptor = openChecked(file, expected)
  if (descriptor === undefined) {
    throw new UserError(`Not an agy conversation file: ${oneLine(file)}`)
  }
  return { file, descriptor }
}

/** Transcripts only grow, so an older copy is the beginning of the newer one. */
function isPrefix(older: string, newer: string): boolean {
  const beginning = readFileSync(older)
  return beginning.equals(readFileSync(newer).subarray(0, beginning.length))
}
