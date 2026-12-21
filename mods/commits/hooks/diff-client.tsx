/* @jsxRuntime classic */
/* @jsx h */
/* @jsxFrag Fragment */
import type {
  ClientKeyEvent,
  ClientModule,
  ClientPointerEvent,
  ClientSurface,
  RenderElement,
  TextProps,
} from 'claude-code'

/**
 * One drawn row: its text and how it is drawn, as the pane's content lines
 * are shaped.
 */
export type ClientLine = {
  text: string
  color?: string
  weight?: TextProps['weight']
  dim?: boolean
}

/**
 * A range of content lines, by index into the pane's content, inclusive.
 */
export type LineRange = {
  from: number
  to: number
}

/**
 * What the pane hands the diff region: the window of lines it draws, where
 * the window starts in the content, the ranges already included, and, while
 * the content has the keys, the lines under the cursor: one line, or the range
 * being marked.
 */
export type DiffClientProps = {
  offset: number
  lines: ClientLine[]
  included: LineRange[]
  marked?: LineRange
}

/**
 * What the region posts to the hooks module: a drag's range, a click on an
 * included range, a click elsewhere, which hands the content the keys, or a
 * key the pane reads as it does its own: a line or a page up or down, a mark,
 * a switch between the list and the content, or an ask.
 */
export type DiffClientPost =
  | { kind: 'select'; from: number; to: number }
  | { kind: 'click'; at: number }
  | { kind: 'focus' }
  | { kind: 'line'; by: 1 | -1 }
  | { kind: 'page'; by: 1 | -1 }
  | { kind: 'mark' }
  | { kind: 'switch' }
  | { kind: 'ask' }

type State = {
  anchor: number | null
  focus: number | null
  /** Whether a `move` came since the `down`: a drag, not a click. */
  isDrag: boolean
}

const IDLE: State = { anchor: null, focus: null, isDrag: false }

/**
 * The colours of an inclusion wherever it is marked (a commit's row, the
 * region's gutter, the commit reference in the prompt box): green for a whole
 * commit, yellow for some of its lines.
 */
export const WHOLE_INCLUDED_COLOR = 'green'
export const LINES_INCLUDED_COLOR = 'yellow'

/**
 * The gutter before each line: the included mark on an included range's
 * first and last lines, a dashed rule on the lines between, or blank.
 */
export const RANGE_END_MARK = '⧉ '
export const RANGE_RULE = '┊ '
const NO_MARK = '  '

/**
 * The gutter drawn before a content line.
 *
 * @param at the line's index in the content
 * @param included the included ranges of the selected commit
 * @returns the gutter's text, two columns
 */
export function gutterOf(at: number, included: readonly LineRange[]): string {
  const ranges = included.filter(range => at >= range.from && at <= range.to)

  if (ranges.length === 0) {
    return NO_MARK
  }

  return ranges.some(range => at === range.from || at === range.to) ? RANGE_END_MARK : RANGE_RULE
}

let current: DiffClientProps = { offset: 0, lines: [], included: [] }

/**
 * Draws the selected commit's content and turns a drag over its lines into a
 * range the hooks module includes: `down` anchors, `move` extends, `up` posts.
 * A click on an included range posts it back to be excluded; a click elsewhere
 * posts a focus, as the region takes the keys. Then the arrows, `j` and `k`
 * post a line, the page keys, Space, `f` and `b` a page, `v` a mark, Tab a
 * switch and `a` an ask: what each does is the hooks module's to say, by
 * whether the list or the content has the keys. The lines under the cursor
 * are drawn inverse, as a drag is.
 *
 * @param props the window of lines, its offset, the included ranges, the cursor
 * @param surface the region's elements, state, size, input and port
 * @returns the rows
 */
const diffClient: ClientModule<DiffClientProps, State> = (props, surface) => {
  current = props

  const { Box, Text } = surface.elements

  if (surface.state === undefined) {
    surface.onPointer(event => onPointer(event, surface))
    surface.onKey(event => onKey(event, surface))
    surface.setState(IDLE)
  }

  const state = surface.state ?? IDLE
  const dragged = rangeOf(state)
  const marked = props.marked ?? null
  const isIn = (range: LineRange | null, at: number): boolean =>
    range !== null && at >= range.from && at <= range.to

  const rows: RenderElement[] = props.lines.map((line, index) => {
    const at = props.offset + index
    const isInverse = isIn(dragged, at) || isIn(marked, at)
    const gutter = gutterOf(at, props.included)

    return (
      <Box flexDirection="row">
        <Text
          color={LINES_INCLUDED_COLOR}
          {...(gutter === RANGE_RULE ? { dimColor: true } : {})}
        >
          {gutter}
        </Text>
        <Text
          wrap="truncate-end"
          {...(isInverse ? { inverse: true } : {})}
          {...(line.color !== undefined ? { color: line.color } : {})}
          {...(line.weight !== undefined ? { weight: line.weight } : {})}
          {...(line.dim ? { dimColor: true } : {})}
        >
          {line.text === '' ? ' ' : line.text}
        </Text>
      </Box>
    )
  })

  return <Box flexDirection="column">{rows}</Box>
}

function rangeOf(state: State): LineRange | null {
  if (state.anchor === null || state.focus === null) {
    return null
  }

  return {
    from: Math.min(state.anchor, state.focus),
    to: Math.max(state.anchor, state.focus),
  }
}

/** The content line under a region row, clamped to the window. */
function lineAt(y: number): number {
  const last = Math.max(0, current.lines.length - 1)

  return current.offset + Math.max(0, Math.min(last, y))
}

function onPointer(event: ClientPointerEvent, surface: ClientSurface<State>) {
  const state = surface.state ?? IDLE
  const at = lineAt(event.y)

  if (event.type === 'down' && event.button === 'left') {
    surface.setState({ anchor: at, focus: at, isDrag: false })

    return
  }

  if (state.anchor === null) {
    return
  }

  if (event.type === 'move' && event.button === 'left') {
    if (state.focus !== at || !state.isDrag) {
      surface.setState({ ...state, focus: at, isDrag: true })
    }

    return
  }

  if (event.type === 'up') {
    const from = Math.min(state.anchor, at)
    const to = Math.max(state.anchor, at)
    const isOnIncluded = current.included.some(range => at >= range.from && at <= range.to)

    if (state.isDrag) {
      surface.post({ kind: 'select', from, to } satisfies DiffClientPost)
    } else if (isOnIncluded) {
      surface.post({ kind: 'click', at } satisfies DiffClientPost)
    } else {
      surface.post({ kind: 'focus' } satisfies DiffClientPost)
    }

    surface.setState(IDLE)
  }
}

function onKey(event: ClientKeyEvent, surface: ClientSurface<State>) {
  const post = postForKey(event)

  if (post !== null) {
    surface.post(post)
  }
}

/**
 * What a key in the region asks of the hooks module, or null for a key
 * the region ignores.
 *
 * @param event the key
 * @returns the post, or null
 */
export function postForKey(event: ClientKeyEvent): DiffClientPost | null {
  if (event.key === 'a' && !event.ctrl && !event.meta) {
    return { kind: 'ask' }
  }

  if (event.key === 'tab') {
    return { kind: 'switch' }
  }

  if (event.key === 'v' && !event.ctrl && !event.meta) {
    return { kind: 'mark' }
  }

  switch (event.key) {
    case 'down':
    case 'j':
      return { kind: 'line', by: 1 }
    case 'up':
    case 'k':
      return { kind: 'line', by: -1 }
    case 'pagedown':
    case 'f':
    case 'space':
      return { kind: 'page', by: 1 }
    case 'pageup':
    case 'b':
      return { kind: 'page', by: -1 }
    default:
      return null
  }
}

export default diffClient
