import { readFileSync } from 'node:fs'
import { isString, isStringList } from '../config.ts'
import { UserError } from '../errors.ts'
import { oneLine } from '../text.ts'
import { ownCommand } from './claude.ts'

/** Hooks of the user, as matcher groups by event, to be added to mthop's. */
export type UserHooks = ReadonlyMap<string, readonly object[]>

/** The fields that each type of handler needs. */
const NEEDED = new Map([
  ['command', ['command']],
  ['http', ['url']],
  ['mcp_tool', ['server', 'tool']],
  ['prompt', ['prompt']],
  ['agent', ['prompt']],
])

const isBoolean = (value: unknown) => typeof value === 'boolean'

/**
 * What the known fields of a handler hold. Claude Code may drop a whole settings file for one value
 * of the wrong type, mthop's hooks with it. Other fields are passed on as they are.
 */
const FIELDS = new Map<string, (value: unknown) => boolean>([
  ...['command', 'url', 'server', 'tool', 'prompt', 'model', 'if', 'statusMessage'].map(
    (field) => [field, isString] as const,
  ),
  ...['async', 'asyncRewake', 'once'].map((field) => [field, isBoolean] as const),
  ['args', isStringList],
  ['allowedEnvVars', isStringList],
  ['timeout', (value) => typeof value === 'number' && value > 0],
  ['shell', (value) => value === 'bash' || value === 'powershell'],
  ['headers', (value) => isObject(value) && Object.values(value).every(isString)],
  ['input', isObject],
])

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function entries(value: object): Map<string, unknown> {
  return new Map<string, unknown>(Object.entries(value))
}

function isHandler(value: unknown): boolean {
  if (!isObject(value)) return false
  const fields = entries(value)
  const type = fields.get('type')
  const needed = isString(type) ? NEEDED.get(type) : undefined
  return (
    needed !== undefined &&
    needed.every((field) => fields.has(field)) &&
    [...fields].every(([field, held]) => FIELDS.get(field)?.(held) ?? true)
  )
}

function isGroup(value: unknown): value is object {
  if (!isObject(value)) return false
  const fields = entries(value)
  const handlers = fields.get('hooks')
  const matcher = fields.get('matcher')
  return (
    (matcher === undefined || isString(matcher)) &&
    Array.isArray(handlers) &&
    handlers.every(isHandler)
  )
}

/** Claude Code runs identical handlers once, so a copy could take the place of mthop's. */
function repeatsOwn(group: object): boolean {
  const handlers = entries(group).get('hooks')
  const own = JSON.stringify(ownCommand())
  return (
    Array.isArray(handlers) &&
    handlers.some((handler: unknown) => {
      if (!isObject(handler)) return false
      const fields = entries(handler)
      const command = { command: fields.get('command'), args: fields.get('args') }
      return JSON.stringify(command) === own
    })
  )
}

/** Reads the file of `--merge-settings`. No error repeats what is in it, but the name of a key. */
export function readUserHooks(path: string): UserHooks {
  const refuse = (why: string) => new UserError(`--merge-settings ${oneLine(path)}: ${why}`)
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error'
    throw refuse(`the file cannot be read (${code}).`)
  }
  let settings: unknown
  try {
    // Windows editors may start the file with a byte order mark.
    settings = JSON.parse(source.replace(/^\uFEFF/, ''))
  } catch {
    throw refuse('the file is not valid JSON.')
  }
  const shape = 'expected {"hooks": {"<event>": [{"matcher": "...", "hooks": [<handler>]}]}}.'
  if (!isObject(settings)) throw refuse(shape)
  const keys = entries(settings)
  const other = [...keys.keys()].find((key) => key !== 'hooks')
  if (other !== undefined) {
    throw refuse(`only "hooks" can be merged, not "${oneLine(other).slice(0, 64)}".`)
  }
  const hooks = keys.get('hooks')
  if (!isObject(hooks)) throw refuse(shape)
  const events = new Map<string, object[]>()
  for (const [event, groups] of entries(hooks)) {
    if (!Array.isArray(groups) || !groups.every(isGroup)) throw refuse(shape)
    if (groups.some(repeatsOwn)) throw refuse('it repeats a hook of mthop. Remove that one.')
    events.set(event, groups)
  }
  return events
}
