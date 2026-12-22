import { emitKeypressEvents, type Key } from 'node:readline'

/** The part of a terminal's input that the picker needs. */
export type KeyboardInput = NodeJS.ReadableStream & { setRawMode: (mode: boolean) => unknown }

const VISIBLE_ROWS = 10
const HIDE_CURSOR = '\u001b[?25l\u001b[?7l'
const SHOW_CURSOR = '\u001b[?25h\u001b[?7h'

/**
 * Lets the user choose a row with the arrow keys. Resolves with its index, or undefined
 * when cancelled. The input is released before that, so another program can take it over.
 */
export function pick(
  input: KeyboardInput,
  output: NodeJS.WritableStream,
  title: string[],
  rows: string[],
): Promise<number | undefined> {
  let selected = 0
  let drawnLines = 0

  const draw = () => {
    const first = Math.max(0, Math.min(selected - VISIBLE_ROWS + 1, rows.length - VISIBLE_ROWS))
    const lines = rows.slice(first, first + VISIBLE_ROWS).map((row, offset) => {
      const current = first + offset === selected
      return current ? `\u001b[1m> ${row}\u001b[0m` : `  ${row}`
    })
    const more = rows.length > VISIBLE_ROWS ? ` (${selected + 1} of ${rows.length})` : ''
    erase()
    output.write(
      [...title, ...lines, `up/down, enter to choose, esc to cancel${more}`, ''].join('\n'),
    )
    drawnLines = title.length + lines.length + 1
  }
  const erase = () => {
    if (drawnLines > 0) output.write(`\u001b[${drawnLines}A\r\u001b[J`)
  }

  return new Promise((done) => {
    const finish = (choice: number | undefined) => {
      input.off('keypress', onKey)
      input.setRawMode(false)
      input.pause()
      erase()
      output.write(SHOW_CURSOR)
      done(choice)
    }
    const onKey = (_text: string | undefined, key: Key) => {
      if (key.name === 'return') finish(selected)
      else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) finish(undefined)
      else if (key.name === 'up' || key.name === 'down') {
        selected = (selected + (key.name === 'up' ? -1 : 1) + rows.length) % rows.length
        draw()
      }
    }
    emitKeypressEvents(input)
    input.setRawMode(true)
    input.on('keypress', onKey)
    input.resume()
    output.write(HIDE_CURSOR)
    draw()
  })
}
