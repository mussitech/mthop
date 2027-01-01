/**
 * The names of everything mthop writes in its data folder. Whatever writes there takes the name
 * from here, so that a folder holding only what mthop left is still known as its own.
 */
export const BUS_FILE = 'bus.db'
export const CONFIG_FILE = 'config.json'
/** Folder of the briefs of conversations that moved to another tool. */
export const BRIEFS_FOLDER = 'briefs'
/** The one file in the folder of a brief. */
export const BRIEF_FILE = 'brief.md'
export const MOVED_LOG = 'moved.log'
/** Folder of the settings with merged hooks, of the sessions that are open. */
export const SETTINGS_FOLDER = 'settings'
/** The one file in the folder of such settings. */
export const SETTINGS_FILE = 'settings.json'
/** Folder of the sockets of waiting listeners. */
export const WAKE_FOLDER = 'wake'

/** SQLite keeps these beside the bus. */
const BUS_FILES = ['', '-wal', '-shm', '-journal'].map((suffix) => `${BUS_FILE}${suffix}`)
const OWN = [...BUS_FILES, CONFIG_FILE, BRIEFS_FOLDER, MOVED_LOG, SETTINGS_FOLDER, WAKE_FOLDER]

/** Also true for a config still being written: the name `writeConfig` gives it, and digits. */
export function isOwnEntry(name: string): boolean {
  if (OWN.includes(name)) return true
  const draft = `${CONFIG_FILE}.`
  return name.startsWith(draft) && /^\d+$/.test(name.slice(draft.length))
}
