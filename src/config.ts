import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UserError } from './errors.ts'
import { CONFIG_FILE } from './files.ts'
import type { DataFolder } from './private.ts'

/** Accounts added with `mthop add`: the config directory of each, by name. */
export type ConfiguredAccounts = Record<string, string>

export interface Config {
  accounts: ConfiguredAccounts
  /** Where a session that stopped at a limit may be offered to continue, by its account. */
  handoff: Record<string, string[]>
}

export function readConfig(folder: DataFolder): Config {
  const path = join(folder.path, CONFIG_FILE)
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { accounts: {}, handoff: {} }
    }
    throw error
  }
  const config = parseConfig(source)
  if (!config) {
    throw new UserError(`${path} is not valid. Expected: {"accounts": {"<name>": "<directory>"}}`)
  }
  return config
}

function parseConfig(source: string): Config | undefined {
  let config: unknown
  try {
    config = JSON.parse(source)
  } catch {
    return undefined
  }
  if (typeof config !== 'object' || !config || !('accounts' in config)) return undefined
  const accounts = parseRecord(config.accounts, isString)
  const handoff = parseRecord('handoff' in config ? config.handoff : {}, isStringList)
  return accounts && handoff && { accounts, handoff }
}

function parseRecord<T>(
  value: unknown,
  isValid: (item: unknown) => item is T,
): Record<string, T> | undefined {
  if (typeof value !== 'object' || !value) return undefined
  const record: Record<string, T> = {}
  for (const [key, item] of Object.entries(value)) {
    if (!isValid(item)) return undefined
    record[key] = item
  }
  return record
}

export function isString(value: unknown): value is string {
  return typeof value === 'string'
}

export function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString)
}

/** The fields of a parsed JSON object, and none for any other value. */
export function fields(value: unknown): Map<string, unknown> {
  return new Map<string, unknown>(typeof value === 'object' && value ? Object.entries(value) : [])
}

export function writeConfig(folder: DataFolder, config: Config): void {
  mkdirSync(folder.path, { recursive: true, mode: 0o700 })
  const path = join(folder.path, CONFIG_FILE)
  // Written aside and renamed, so a crash cannot leave half a file.
  const draft = `${path}.${process.pid}`
  writeFileSync(draft, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  renameSync(draft, path)
}
