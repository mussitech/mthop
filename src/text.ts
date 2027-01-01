/** Controls, zero-width characters, direction overrides and invisible "tag" characters. */
const HIDDEN =
  /(?![\n\t])\p{Cc}|[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu

/** Removes what a reader cannot see, or what could act on a terminal or disguise the text. */
export function visible(text: string): string {
  return text.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(HIDDEN, '')
}

/** One argument of a shell command, taken literally. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

const UNPRINTABLE = new RegExp(`[\\n\\t\\u2028\\u2029]|${HIDDEN.source}`, 'gu')

/**
 * JSON that is safe to show in a terminal and parses to the same value. What `visible` removes or
 * converts, and JSON.stringify leaves as it is, becomes `\uXXXX`, one for each UTF-16 unit.
 */
export function safeJson(value: unknown): string {
  return JSON.stringify(value).replace(UNPRINTABLE, (character) =>
    character
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join(''),
  )
}

/** Also what would end the quotes, escape the next character or expand a history entry. */
const ESCAPED = new RegExp(`['\\\\!]|${UNPRINTABLE.source}`, 'gu')

/**
 * One argument of a command that is shown to be copied. Characters that could act on a terminal are
 * written as their bytes, in the `$'...'` form of bash and zsh, and so are quotes, `\` and `!`.
 * The last two take that form too: fish and tcsh read them inside plain single quotes.
 */
export function shellWord(value: string): string {
  if (value.search(UNPRINTABLE) === -1 && !/[\\!]/.test(value)) return shellQuote(value)
  const escaped = value.replace(ESCAPED, (character) =>
    [...Buffer.from(character)].map((byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join(''),
  )
  return `$'${escaped}'`
}

/** The same, left bare when it is a plain name or id. */
export function plainWord(value: string): string {
  return /^[\w-]+$/.test(value) ? value : shellWord(value)
}

/** The same, on a single line: for names and paths inside a table, a title or an error. */
export function oneLine(text: string): string {
  return visible(text).replace(/\s+/g, ' ').trim()
}

/**
 * `oneLine`, cut to take at most `columns` of a terminal, with "..." where it was cut. Anything
 * beyond ASCII is counted as two columns, the most a terminal gives it.
 */
export function clipLine(text: string, columns: number): string {
  const line = oneLine(text)
  let used = 0
  let start = ''
  for (const character of line) {
    used += /^[ -~]$/.test(character) ? 1 : 2
    if (used > columns) return `${start}...`
    if (used <= columns - 3) start += character
  }
  return line
}
