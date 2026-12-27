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

/** The same, on a single line: for names and paths inside a table, a title or an error. */
export function oneLine(text: string): string {
  return visible(text).replace(/\s+/g, ' ').trim()
}
