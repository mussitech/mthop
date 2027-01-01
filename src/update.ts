import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { UserError } from './errors.ts'
import { oneLine } from './text.ts'

export const REGISTRY_URL = 'https://registry.npmjs.org/mthop/latest'
const TIMEOUT_MS = 10_000
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/
const NUMERIC_PART = /^\d+$/

export function isValidVersion(value: string): boolean {
  return SEMVER_PATTERN.test(value)
}

function splitVersion(version: string): { core: [number, number, number]; pre: string[] } {
  const dashIndex = version.indexOf('-')
  const coreText = dashIndex === -1 ? version : version.slice(0, dashIndex)
  const preText = dashIndex === -1 ? '' : version.slice(dashIndex + 1)
  const nums = coreText.split('.').map((part) => {
    const n = Number(part)
    return Number.isFinite(n) ? n : 0
  })
  return {
    core: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0],
    pre: preText ? preText.split('.') : [],
  }
}

/** Compares two semver strings. Returns -1 if a < b, 0 if equal, 1 if a > b. */
export function compareVersions(a: string, b: string): number {
  const left = splitVersion(a)
  const right = splitVersion(b)

  for (let i = 0; i < 3; i++) {
    const lv = left.core[i] ?? 0
    const rv = right.core[i] ?? 0
    if (lv !== rv) return lv < rv ? -1 : 1
  }

  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1

  const len = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < len; i++) {
    const lp = left.pre[i]
    const rp = right.pre[i]
    if (lp === undefined) return -1
    if (rp === undefined) return 1
    if (lp === rp) continue
    const lNum = NUMERIC_PART.test(lp)
    const rNum = NUMERIC_PART.test(rp)
    if (lNum && rNum) return Number(lp) < Number(rp) ? -1 : 1
    if (lNum) return -1
    if (rNum) return 1
    return lp < rp ? -1 : 1
  }
  return 0
}

export function isLocalCheckout(packageRoot: string): boolean {
  return existsSync(join(packageRoot, '.git'))
}

export async function fetchLatestVersion(fetchFn: typeof fetch = fetch): Promise<string> {
  let response: Response
  try {
    response = await fetchFn(REGISTRY_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    const detail = error instanceof Error ? oneLine(error.message) : 'network error'
    throw new UserError(`Could not check npm for updates: ${detail}.`)
  }

  if (!response.ok) {
    throw new UserError(`Could not check npm for updates (HTTP ${response.status}).`)
  }

  let data: unknown
  try {
    data = await response.json()
  } catch {
    throw new UserError('npm returned an invalid response while checking for updates.')
  }

  const version =
    typeof data === 'object' && data !== null && 'version' in data ? data.version : undefined
  if (typeof version !== 'string' || !isValidVersion(version)) {
    throw new UserError('npm returned an invalid version string.')
  }
  return version
}

export function installVersion(version: string): Promise<number> {
  if (!isValidVersion(version)) {
    return Promise.reject(new UserError(`Invalid version "${oneLine(version)}".`))
  }
  if (process.platform === 'win32') {
    // npm is a script there, and a bare name is looked for in the current folder first.
    return Promise.reject(
      new UserError(
        `mthop does not run npm on Windows. Update with: npm install -g mthop@${version}`,
      ),
    )
  }
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['install', '-g', `mthop@${version}`], { stdio: 'inherit' })
    child.on('error', (error) => {
      if ('code' in error && error.code === 'ENOENT') {
        reject(new UserError('npm is not installed, or not in your PATH.'))
        return
      }
      reject(new UserError(`Could not run npm: ${oneLine(error.message)}.`))
    })
    child.on('close', (code) => {
      resolve(code ?? 1)
    })
  })
}

export interface RunUpdateOptions {
  currentVersion: string
  packageRoot: string
  checkOnly: boolean
  fetchLatest?: () => Promise<string>
  install?: (version: string) => Promise<number>
  out?: (line: string) => void
  err?: (line: string) => void
}

export async function runUpdate(options: RunUpdateOptions): Promise<number> {
  const fetchLatest = options.fetchLatest ?? fetchLatestVersion
  const install = options.install ?? installVersion
  const out = options.out ?? ((line: string) => void process.stdout.write(`${line}\n`))
  const err = options.err ?? ((line: string) => void process.stderr.write(`${line}\n`))

  const latest = await fetchLatest()
  const cmp = compareVersions(options.currentVersion, latest)
  if (cmp === 0) {
    out(`mthop ${options.currentVersion} is already up to date.`)
    return 0
  }
  if (cmp > 0) {
    out(`mthop ${options.currentVersion} is ahead of npm (${latest}).`)
    return 0
  }
  if (options.checkOnly) {
    // On Windows "mthop update" refuses to run npm, so the command to type is npm's.
    const command = process.platform === 'win32' ? `npm install -g mthop@${latest}` : 'mthop update'
    out(`Update available: ${options.currentVersion} -> ${latest}. Run "${command}" to install.`)
    return 0
  }
  if (isLocalCheckout(options.packageRoot)) {
    throw new UserError(
      `This mthop runs from a local git checkout (${oneLine(options.packageRoot)}). Update it with: git pull && npm run build`,
    )
  }

  out(`Updating mthop ${options.currentVersion} -> ${latest}...`)
  const code = await install(latest)
  if (code === 0) {
    out(`Updated mthop to ${latest}.`)
    return 0
  }
  err(`Update failed (npm exited with code ${code}). Try: npm install -g mthop@${latest}`)
  return code
}
