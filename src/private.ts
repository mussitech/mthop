import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { UserError } from './errors.ts'
import { oneLine } from './text.ts'

type Kind = 'directory' | 'file'

/** SYSTEM and Administrators, as Windows writes them in SDDL: like root, they cannot be kept out. */
const MACHINE = ['SY', 'BA', 'S-1-5-18', 'S-1-5-32-544']
const TIMEOUT_MS = 10_000

let ownSid: string | undefined

/**
 * Leaves a file or directory to its owner alone. POSIX modes do nothing on Windows, so its access
 * list is changed there and read back. Throws when that cannot be confirmed.
 */
export function makePrivate(path: string, kind: Kind): void {
  if (process.platform !== 'win32') {
    chmodSync(path, kind === 'directory' ? 0o700 : 0o600)
    return
  }
  try {
    restrictAccess(resolve(path), kind)
  } catch (error) {
    const detail = error instanceof Error ? oneLine(error.message) : 'unknown error'
    throw new UserError(
      `Could not make ${oneLine(path)} private to your Windows account (${detail}). Set MTHOP_HOME to a folder that you own on an NTFS drive.`,
    )
  }
}

function restrictAccess(path: string, kind: Kind): void {
  const user = (ownSid ??= currentSid())
  // SDDL calls the built-in Administrator account "LA" instead of writing its SID.
  const own = user.endsWith('-500') ? [user, 'LA'] : [user]
  const isPrivate = () => allowsOnly(accessList(path), own)
  if (!isPrivate()) {
    const rights = kind === 'directory' ? '(OI)(CI)F' : 'F'
    const grant = ['/inheritance:r', '/grant:r', `*${user}:${rights}`]
    icacls(path, ...grant)
    if (!isPrivate()) {
      // Entries that name others survive the above. A reset drops them.
      icacls(path, '/reset')
      icacls(path, ...grant)
      if (!isPrivate()) throw new Error('others still have access')
    }
  }
  // An owner can always change the access list. Fails for what another user keeps for themselves.
  icacls(path, '/setowner', `*${user}`)
}

/** Whether the owner has an entry, and nobody else does apart from the machine itself. */
function allowsOnly(sddl: string, own: string[]): boolean {
  // What follows "S:" is the audit list, which grants nothing.
  const [list = ''] = sddl.split('S:')
  const granted = [...list.matchAll(/\(([^()]*)\)/g)]
    .map((match) => (match[1] ?? '').split(';'))
    .filter(([type]) => type !== 'D')
  // Any other kind of entry, and any trustee not named here, counts as access for others.
  const allowed = [...own, ...MACHINE]
  return (
    granted.every(([type, , , , , trustee = '']) => type === 'A' && allowed.includes(trustee)) &&
    granted.some(([, , , , , trustee = '']) => own.includes(trustee))
  )
}

/** The access list in SDDL, which unlike the printed one does not depend on the language. */
function accessList(path: string): string {
  const folder = mkdtempSync(join(tmpdir(), 'mthop-acl-'))
  try {
    const saved = join(folder, 'acl')
    icacls(path, '/save', saved)
    // UTF-16: the name of the file, then its list. Without one, nothing counts as private.
    const lines = readFileSync(saved, 'utf16le').split(/\r?\n/)
    return lines.find((line) => line.startsWith('D:')) ?? ''
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

function currentSid(): string {
  const output = system('whoami.exe', ['/user', '/fo', 'csv', '/nh'])
  const sid = /"(S-1-[\d-]+)"/.exec(output)?.[1]
  if (!sid) throw new Error('whoami did not name your account')
  return sid
}

function icacls(path: string, ...args: string[]): void {
  system('icacls.exe', [path, ...args, '/q'])
}

/** Runs a program of Windows by its full path, so that none in the current folder is taken. */
function system(program: string, args: string[]): string {
  const file = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', program)
  return execFileSync(file, args, { encoding: 'utf8', stdio: 'pipe', timeout: TIMEOUT_MS })
}
