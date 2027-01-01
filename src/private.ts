import { lstatSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { UserError } from './errors.ts'
import { oneLine } from './text.ts'

/**
 * Called before anything is read from or written to the data folder. POSIX modes keep it private,
 * so there is nothing to do there. They do nothing on Windows, where the folder has to be inside
 * the user's own profile instead: what is created there inherits an access list for that user,
 * SYSTEM and Administrators only. mthop does not read or change access lists, so sharing added by
 * hand to the profile, or to a folder in it, still applies.
 */
export function assertDataFolder(directory: string): void {
  if (process.platform !== 'win32') return
  // Asked of the system: USERPROFILE, which homedir() reads, can be set by anything.
  const profile = userInfo().homedir
  const real = realLocation(resolve(directory))
  if (real !== undefined && isInside(realpathSync.native(profile), real)) return
  throw new UserError(
    `${oneLine(directory)} is not a folder inside your Windows user folder (${oneLine(profile)}). mthop keeps its data only there, where other users cannot write. Change MTHOP_HOME.`,
  )
}

/** Whether a Windows path is somewhere under a folder. Both must already have their links resolved. */
export function isInside(folder: string, path: string): boolean {
  const way = win32.relative(folder, path)
  return way !== '' && way !== '..' && !way.startsWith('..\\') && !win32.isAbsolute(way)
}

/**
 * Where a path really leads, with symlinks, junctions and short names resolved, whether or not all
 * of it exists yet. Undefined when that cannot be told, as for a link that leads nowhere.
 */
function realLocation(path: string): string | undefined {
  const missing: string[] = []
  let current = path
  try {
    while (!lstatSync(current, { throwIfNoEntry: false })) {
      const parent = dirname(current)
      if (parent === current) return undefined
      missing.unshift(basename(current))
      current = parent
    }
    return join(realpathSync.native(current), ...missing)
  } catch {
    return undefined
  }
}
