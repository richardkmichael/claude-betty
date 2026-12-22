/* @jsxRuntime classic */
/* @jsx h */
/* @jsxFrag Fragment */
import type { ClientModule, ClientPointerEvent, ClientSurface } from 'claude-code'

/** One folded pin as the list draws it: its id, its one line, and its card's colour. */
export type FoldedRow = {
  id: string
  title: string
  color: string
}

/**
 * What the pane hands the list of folded pins: the pins in order, the columns
 * the list has, and the marks its cards share with the open ones.
 */
export type FoldedProps = {
  rows: FoldedRow[]
  columns: number
  foldedMark: string
  pinMark: string
  /** The cells the pin mark takes: two for an emoji. */
  pinMarkColumns: number
}

/**
 * What the list posts to the hooks module: the pins' order after a drop, by
 * id, or a click landed on a pin's fold mark or its pin mark. Ids and not
 * places in the list, which may have changed by the time the post is read.
 */
export type FoldedPost =
  | { kind: 'order'; ids: string[] }
  | { kind: 'open'; id: string }
  | { kind: 'unpin'; id: string }

/** A redraw counter: the drag itself is kept beside it, where a listener reads it at once. */
type State = number

/**
 * The press in progress: the pin taken, the row the pointer went down on, the
 * place the pointer has the pin now, and whether the pin has left its place,
 * which makes the press a drag and not a click. Kept here and not in the instance's state, which a
 * listener reads a frame late: an `up` that follows a `down` within a frame
 * would find no press. The pane draws one list, so one variable serves.
 */
let press: { from: number; downY: number; to: number; isDrag: boolean } | null = null

/**
 * The order last dropped, by id, drawn until the hooks module hands the rows
 * back in it, so the list does not flash the old order after a drop.
 */
let dropped: readonly string[] | null = null

/**
 * The rows at rest as last drawn, which is what a press lands on: as dropped
 * while the hooks module has yet to hand them back so, else as handed over.
 * A drag moves one of them, and its places are places in these.
 */
let resting: readonly FoldedRow[] = []

let current: FoldedProps = {
  rows: [],
  columns: 0,
  foldedMark: '',
  pinMark: '',
  pinMarkColumns: 1,
}

/**
 * A folded card is a border, one line and a border; a blank row parts two
 * cards. Set as heights and not left to what a card holds: the desktop app
 * draws a border thinner than a row, and a pointer's row would then name an
 * earlier card than the one under it.
 */
const CARD_ROWS = 3
const GAP_ROWS = 1
const PITCH_ROWS = CARD_ROWS + GAP_ROWS

/** The columns a card's border and padding take on each side. */
const SIDE_COLUMNS = 2

/** The columns beside the title, the pin mark's own aside: the fold mark, a space after it, a space before the pin mark. */
const CONTROLS_COLUMNS = 3

/**
 * The rows the list of folded pins takes.
 *
 * @param count the pins
 * @returns the rows, the gaps between the cards included
 */
export function foldedRowsOf(count: number): number {
  return Math.max(0, count * PITCH_ROWS - GAP_ROWS)
}

/** The rows with the one at `from` moved to `to`. */
export function movedRows<T>(rows: readonly T[], from: number, to: number): T[] {
  const row = rows[from]

  if (row === undefined) {
    return [...rows]
  }

  const rest = rows.filter((_, index) => index !== from)

  return [...rest.slice(0, to), row, ...rest.slice(to)]
}

/**
 * Draws the folded pins, a card each, and reorders them by a drag: `down`
 * takes the pin under the pointer and draws its border bold, each `move` puts
 * it as many places on as the pointer has gone, the list drawn in that order
 * as it goes, and `up` posts the move. A press that never moved its pin is a
 * click: on the fold mark it posts an open, on
 * the pin mark an unpin.
 *
 * @param props the pins in order, the columns and the marks
 * @param surface the region's elements, state, input and port
 * @returns the cards
 */
const foldedClient: ClientModule<FoldedProps, State> = (props, surface) => {
  current = props

  const { Box, Text } = surface.elements

  if (surface.state === undefined) {
    press = null
    dropped = null
    surface.onPointer(event => onPointer(event, surface))
    surface.setState(0)
  }

  const ids = props.rows.map(row => row.id)

  if (dropped !== null && dropped.join('\n') === ids.join('\n')) {
    dropped = null
  }

  const waiting = dropped

  resting =
    waiting !== null
      ? [...props.rows].sort((a, b) => waiting.indexOf(a.id) - waiting.indexOf(b.id))
      : props.rows

  const shown = press !== null ? movedRows(resting, press.from, press.to) : resting
  const grabbedAt = press !== null ? press.to : null
  const titleColumns = Math.max(
    1,
    columnsOf(surface) - 2 * SIDE_COLUMNS - CONTROLS_COLUMNS - props.pinMarkColumns,
  )

  return (
    <Box flexDirection="column" gap={GAP_ROWS}>
      {shown.map((row, index) => (
        <Box
          flexDirection="row"
          alignItems="center"
          height={CARD_ROWS}
          flexShrink={0}
          borderStyle={index === grabbedAt ? 'bold' : 'round'}
          borderColor={row.color}
          paddingX={1}
        >
          <Text dimColor>{`${props.foldedMark} `}</Text>
          <Box width={titleColumns}>
            <Text wrap="truncate-end">{row.title === '' ? ' ' : row.title}</Text>
          </Box>
          <Text color={row.color}>{` ${props.pinMark}`}</Text>
        </Box>
      ))}
    </Box>
  )
}

/** The columns the list is drawn in: as laid out, or before that as the pane said. */
function columnsOf(surface: ClientSurface<State>): number {
  return surface.columns > 0 ? surface.columns : current.columns
}

/** The place under a region row, a gap counted with the card above it, clamped to the list. */
function pinAt(y: number): number {
  return Math.max(0, Math.min(resting.length - 1, Math.floor(y / PITCH_ROWS)))
}

/**
 * The place a drag has its pin at: one on for each card's height the pointer
 * has gone from where it went down, the first at half of one.
 */
function placeOf(drag: { from: number; downY: number }, y: number): number {
  const gone = y - drag.downY
  const places = Math.sign(gone) * Math.round(Math.abs(gone) / PITCH_ROWS)

  return Math.max(0, Math.min(resting.length - 1, drag.from + places))
}

/** Which of a card's marks a column is on or beside, if either. */
function markAt(x: number, columns: number): 'open' | 'unpin' | null {
  const pinColumn = columns - SIDE_COLUMNS - current.pinMarkColumns
  const foldColumn = SIDE_COLUMNS

  if (x >= pinColumn - 1 && x <= columns - SIDE_COLUMNS) {
    return 'unpin'
  }

  return x === foldColumn || x === foldColumn - 1 ? 'open' : null
}

function onPointer(event: ClientPointerEvent, surface: ClientSurface<State>) {
  const redraw = () => surface.setState((surface.state ?? 0) + 1)

  if (event.type === 'down' && event.button === 'left') {
    if (resting.length > 0) {
      const from = pinAt(event.y)

      press = { from, downY: event.y, to: from, isDrag: false }
      redraw()
    }

    return
  }

  if (press === null) {
    return
  }

  // The button came up where the region did not hear it: the pin is let go.
  if (event.type === 'move' && event.button === undefined) {
    press = null
    redraw()

    return
  }

  if (event.type === 'move' && event.button === 'left') {
    const to = placeOf(press, event.y)

    if (to !== press.to || !press.isDrag) {
      const isDrag = press.isDrag || to !== press.from

      if (isDrag) {
        press = { ...press, to, isDrag }
        redraw()
      }
    }

    return
  }

  if (event.type === 'up') {
    const { from, isDrag } = press
    const to = placeOf(press, event.y)
    const pin = resting[from]

    press = null
    redraw()

    if (isDrag) {
      if (to !== from) {
        const ids = movedRows(resting, from, to).map(row => row.id)

        dropped = ids
        surface.post({ kind: 'order', ids } satisfies FoldedPost)
      }

      return
    }

    const mark = markAt(event.x, columnsOf(surface))

    if (pin !== undefined && mark !== null) {
      surface.post({ kind: mark, id: pin.id } satisfies FoldedPost)
    }
  }
}

export default foldedClient
