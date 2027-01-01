export interface LaunchOptions {
  name: string
  agent: string | undefined
  dangerous: boolean
  prompt: string | undefined
  /** The tool's id of a conversation to continue. */
  conversation: string | undefined
  /** Arguments after `--`, handed to the tool untouched. */
  extraArgs: string[]
  /** A file of the settings with the user's hooks merged in, for Claude Code only. */
  settingsFile?: string
}
