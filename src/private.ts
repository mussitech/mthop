import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { UserError } from './errors.ts'
import { oneLine } from './text.ts'

/** Each retry follows a part that appeared meanwhile, so this covers several missing levels. */
const LOCATE_ATTEMPTS = 8

/**
 * The data folder, checked. Only `resolve` makes one, so nothing is opened in a folder that was not
 * checked, and everything is reached through `path`, never through the value it came from again.
 */
export class DataFolder {
  /** Absolute. */
  readonly #path: string

  private constructor(path: string) {
    this.#path = path
  }

  get path(): string {
    return this.#path
  }

  static resolve(directory: string): DataFolder {
    if (directory === '') {
      throw new UserError('MTHOP_HOME is empty. Unset it, or set it to a folder.')
    }
    return new DataFolder(locate(directory))
  }

  /** On Windows, looks again for a link in the folder, for a write that comes after a wait. */
  refuseLinks(): void {
    if (process.platform === 'win32') refuseLinks(this.#path)
  }
}

/**
 * Where to keep the data. POSIX modes keep the folder private, so there that is `directory`, made
 * absolute. They do nothing on Windows, where the folder has to be inside the user's own profile
 * instead: what is created there inherits an access list for that user, SYSTEM and Administrators
 * only. There the path returned is where `directory` really leads, so that a junction on the way,
 * swapped later, moves nothing. mthop does not read or change access lists, so sharing added by
 * hand to the profile, or to a folder in it, still applies. Not covered either: a volume mounted
 * inside the profile, or a folder moved in with its old permissions.
 */
function locate(directory: string): string {
  if (process.platform !== 'win32') return resolve(directory)
  // Asked of the system: USERPROFILE, which homedir() reads, can be set by anything.
  const profile = userInfo().homedir
  // Asked again, from the start: other first runs may be making the folder right now, level by level.
  let real: string | undefined
  for (let attempt = 0; real === undefined && attempt < LOCATE_ATTEMPTS; attempt++) {
    real = realLocation(resolve(directory))
  }
  if (real === undefined || !isInside(realpathSync.native(profile), real)) {
    throw new UserError(
      `${oneLine(directory)} is not a folder inside your Windows user folder (${oneLine(profile)}). mthop keeps its data only there, where other users cannot write. Change MTHOP_HOME.`,
    )
  }
  refuseLinks(real)
  return real
}

/**
 * A junction or symlink in the data folder would take what is written through it elsewhere, out of
 * the profile too. mthop makes none there, so any is refused, wherever it leads now.
 */
function refuseLinks(folder: string): void {
  if (!existsSync(folder)) return
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    // The listing also calls other reparse points links. Only those are looked at again, because a
    // file that SQLite is deleting cannot be.
    if (!entry.isSymbolicLink()) continue
    const path = join(folder, entry.name)
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new UserError(
        `${oneLine(path)} is a link. mthop keeps no links in its data folder: remove it.`,
      )
    }
  }
}

/** Whether a Windows path is somewhere under a folder. Both must already have their links resolved. */
export function isInside(folder: string, path: string): boolean {
  const way = win32.relative(folder, path)
  return way !== '' && way !== '..' && !way.startsWith('..\\') && !win32.isAbsolute(way)
}

/**
 * Where a path really leads, with symlinks, junctions and short names resolved, whether or not all
 * of it exists yet. Undefined when that cannot be told, as for a link that leads nowhere, or a part
 * that appeared while it was being resolved.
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
    const real = realpathSync.native(current)
    // A part made since it was looked for was not followed, and may be a junction.
    const [first] = missing
    if (first !== undefined && lstatSync(join(real, first), { throwIfNoEntry: false })) {
      return undefined
    }
    return join(real, ...missing)
  } catch {
    return undefined
  }
}
