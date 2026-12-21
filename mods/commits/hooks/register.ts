import type {
  ClientKeyEvent,
  CommandSpec,
  On,
  PaneCloseArgs,
  PaneOpenArgs,
  ProcessRunInit,
  ProcessRunResult,
  PromptBox,
  PromptDecoration,
  PromptEditInput,
  PromptFillArgs,
  PromptFilled,
  RenderSurface,
  ToolSpec,
  UiFocusArgs,
  UiFocusResult,
  UiOpenResult,
  UiPane,
} from 'claude-code'

import { askTextOf, linesTextOf } from './ask-text-of'
import type { DiffClientPost } from './diff-client'
import { LINES_INCLUDED_COLOR, WHOLE_INCLUDED_COLOR } from './diff-client'
import * as Git from './git'
import * as Names from './names'
import {
  EMPTY_MODEL,
  clientPropsOf,
  commitKeyOf,
  commitOfKey,
  contentLinesFor,
  markedOf,
  contentLinesOf,
  CARRIER_KEYS,
  paneView,
  windowOf,
  type DiffState,
  type LineRange,
  type PaneModel,
} from './pane-view'

/**
 * The engine as the plugin calls it: bound once at `session.start`, so every
 * `$` call the plugin makes is listed in one place.
 */
type Host = {
  run: (
    argv: readonly string[],
    init?: ProcessRunInit,
  ) => Promise<ProcessRunResult>
  openPane: (pane: PaneOpenArgs) => Promise<UiOpenResult>
  closePane: (pane: PaneCloseArgs) => Promise<void>
  invalidate: () => void
  uiLog: (text: string) => void
  registerCommand: (spec: CommandSpec) => Promise<unknown>
  registerTool: (spec: ToolSpec) => Promise<{ tool: string }>
  focus: (args: UiFocusArgs) => Promise<UiFocusResult>
  panes: () => Promise<readonly UiPane[]>
  surfaces: () => Promise<readonly RenderSurface[]>
  promptRead: () => Promise<PromptBox>
  promptFill: (args: PromptFillArgs) => Promise<PromptFilled>
}

/**
 * One thing included to ride the next prompt: a whole commit, or a range of
 * lines of one; its commit reference for the prompt box, its block for the
 * model, and whether the commit reference is in the box.
 */
type Included = {
  key: string
  sha: string
  short: string
  commitReference: string
  text: string
  isWritten: boolean
} & ({ kind: 'commit' } | { kind: 'lines'; range: LineRange })

/** An included range of lines. */
type IncludedLines = Included & { kind: 'lines' }

/** The model's `show` input once checked: what to list, and its notes by sha. */
type ShowInput = {
  selection: Git.Selection | null
  notes: Readonly<Record<string, string>>
}

const NOTE_MAX_CHARS = 300

/** What the prompt reads when only commit references were typed. */
const COMMIT_REFERENCES_ONLY_TEXT = 'See the attached commit.'

/** Rows one wheel tick moves the content; an arrow moves one. */
const WHEEL_ROWS = 3

const TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    range: {
      type: 'string',
      description:
        'A git revision range to list, newest first, as git log takes it: ' +
        'main..HEAD, or revisions separated by spaces, HEAD ^HEAD~3. ' +
        'Leave out when giving `commits`.',
    },
    commits: {
      type: 'array',
      description:
        'Commits to show, in this order, each by sha with an optional note ' +
        'drawn under it.',
      items: {
        type: 'object',
        properties: {
          sha: { type: 'string' },
          note: {
            type: 'string',
            description:
              'A line the user sees under the commit: a question, or why ' +
              'it is shown.',
          },
        },
        required: ['sha'],
      },
    },
  },
}

/**
 * The commit reference the prompt box carries for an included commit; the
 * person sees it where the engine's own attachments show, and deleting it
 * excludes.
 *
 * @param short the commit's abbreviated sha
 * @returns the commit reference
 */
export function commitReferenceOf(short: string): string {
  return commitReferenceTextOf(short)
}

/**
 * The commit reference for a range of a commit's content lines: the commit, a
 * colon, and the range, which keeps several ranges of one commit apart.
 *
 * @param short the commit's abbreviated sha
 * @param range the content lines, inclusive
 * @returns the commit reference
 */
export function linesCommitReferenceOf(short: string, range: LineRange): string {
  return commitReferenceTextOf(`${short}:${range.from}-${range.to}`)
}

/** The mark every commit reference begins with. */
const REFERENCE_MARK = '⧉'

/** The shape of every commit reference: the mark, then what it names. */
function commitReferenceTextOf(inner: string): string {
  return `${REFERENCE_MARK} ${inner}`
}

/**
 * Any of this plugin's commit references in the text, with the space after
 * it. A reference has no closing mark, so one followed by more of a sha, a
 * colon or a digit is not matched there: `⧉ abc1234:9-10` is not found
 * inside `⧉ abc1234:9-100`.
 */
const COMMIT_REFERENCE_PATTERN = /⧉ [0-9a-f]+(:\d+-\d+)?(?![\w:-]) ?/g

/**
 * One commit reference where it stands in the prompt's text: from its mark to
 * the end of what it names, the end past the space after it, and where its
 * commit's sha ends (before `:<from>-<to>` for a range of lines).
 */
type ReferenceSpan = {
  commitReference: string
  start: number
  end: number
  spanEnd: number
  shaEnd: number
}

function referenceSpansIn(text: string): ReferenceSpan[] {
  return [...text.matchAll(COMMIT_REFERENCE_PATTERN)].map(match => {
    const start = match.index ?? 0
    const commitReference = match[0].trimEnd()
    const end = start + commitReference.length

    return {
      commitReference,
      start,
      end,
      spanEnd: start + match[0].length,
      shaEnd: end - (match[1]?.length ?? 0),
    }
  })
}

/**
 * What an edit of the prompt box does to the written commit references
 * instead of what it would: Opt+Backspace or Shift+Backspace on a range of lines (the cursor in
 * it or after its space) makes it the whole commit, and on a whole commit
 * removes it with its space; an arrow that would land inside one lands at its
 * edge, before it moving left and after it moving right. Every other edit is
 * left alone, null.
 */
export type ReferenceEdit =
  | { kind: 'whole'; lines: string; start: number; end: number; commitReference: string }
  | { kind: 'remove'; start: number; end: number }
  | { kind: 'move'; at: number }

/**
 * The reference edit an edit of the prompt box makes, if any.
 *
 * @param edit the edit, as `prompt.edit` receives it
 * @param written the commit references written in the box
 * @returns the reference edit, or null for an ordinary edit
 */
export function referenceEditOf(
  edit: Pick<PromptEditInput, 'key' | 'text' | 'cursor' | 'start' | 'end' | 'inputText'>,
  written: ReadonlySet<string>,
): ReferenceEdit | null {
  const spans = referenceSpansIn(edit.text).filter(span => written.has(span.commitReference))

  if (edit.inputText === '' && edit.start === edit.end && edit.start !== edit.cursor) {
    const inside = spans.find(span => edit.start > span.start && edit.start < span.end)

    if (!inside) {
      return null
    }

    return { kind: 'move', at: edit.start < edit.cursor ? inside.start : inside.end }
  }

  // Shift reaches the composer only where the terminal sends a modified
  // Backspace (a CSI-u sequence); Opt+Backspace arrives as meta everywhere.
  const isWalk = edit.key?.key === 'backspace' && (edit.key.meta === true || edit.key.shift === true)

  if (!isWalk) {
    return null
  }

  const span = spans.find(candidate => edit.cursor > candidate.start && edit.cursor <= candidate.spanEnd)

  if (!span) {
    return null
  }

  return span.shaEnd < span.end
    ? {
        kind: 'whole',
        lines: span.commitReference,
        start: span.start,
        end: span.spanEnd,
        commitReference: span.commitReference.slice(0, span.shaEnd - span.start),
      }
    : { kind: 'remove', start: span.start, end: span.spanEnd }
}

/**
 * The box with a commit's range-of-lines commit references removed, the
 * cursor kept on the same text: what including the whole commit leaves.
 *
 * @param box the prompt box
 * @param commitReference the whole commit's commit reference
 * @returns the box without them
 */
export function withoutOtherLines(box: PromptBox, commitReference: string): PromptBox {
  let removedBeforeCursor = 0

  const text = box.text.replace(
    COMMIT_REFERENCE_PATTERN,
    (match: string, range: string | undefined, offset: number) => {
      const isLinesOf = range !== undefined && match.trimEnd().slice(0, -range.length) === commitReference

      if (!isLinesOf) {
        return match
      }

      removedBeforeCursor += Math.min(match.length, Math.max(0, box.cursor - offset))

      return ''
    },
  )

  return { text, cursor: box.cursor - removedBeforeCursor }
}

/**
 * The commit references standing whole in the text, in order.
 *
 * @param text the prompt's text
 * @returns the commit references, without the space after each
 */
export function commitReferencesIn(text: string): string[] {
  return [...text.matchAll(COMMIT_REFERENCE_PATTERN)].map(match => match[0].trimEnd())
}

/**
 * The runs that paint each of the given commit references in the text in the
 * colour of its inclusion, as the pane marks it: green for a whole commit,
 * yellow for a range of lines. The space after one is left unpainted.
 *
 * @param text the prompt's text
 * @param commitReferences the commit references to paint
 * @returns the runs, in the text's order
 */
export function commitReferenceDecorationsOf(
  text: string,
  commitReferences: ReadonlySet<string>,
): PromptDecoration[] {
  return [...text.matchAll(COMMIT_REFERENCE_PATTERN)].flatMap(match => {
    const commitReference = match[0].trimEnd()
    const start = match.index ?? 0
    const color = match[1] === undefined ? WHOLE_INCLUDED_COLOR : LINES_INCLUDED_COLOR

    return commitReferences.has(commitReference)
      ? [{ start, end: start + commitReference.length, color }]
      : []
  })
}

/** What the pane does with a key the person pressed while it held the keys. */
export type PaneKeyAction =
  | 'ask'
  | 'page-forward'
  | 'page-back'
  | 'switch'
  | 'line-down'
  | 'line-up'
  | 'mark'
  | 'take'
  | 'pass'

/** Which part of the pane the keys act on: the commit list, or the content. */
export type KeyPlace = 'list' | 'content'

/**
 * Given a key pressed while the pane holds the keys, determine what the pane
 * does with it. Unmodified, Tab and Shift+Tab switch between the list and the
 * content, `a` includes or excludes, Space and `f` page the content forward
 * and `b` back, as `less` does, and `j` and `k` move a line down and up, as
 * the arrows do: the selection in the list, the cursor in the content, where
 * `v` marks a range from it. Any other character,
 * Backspace and Delete are taken, since the composer would otherwise apply
 * them to the draft and the draft's change would release the pane. Named keys
 * the engine scrolls or presses with (Enter, Escape, the arrows, the page
 * keys) and modified chords pass on.
 *
 * @param event the key, as `ui.key` reads it
 * @param place which part of the pane has the keys
 * @returns the action
 */
export function paneKeyActionOf(event: ClientKeyEvent, place: KeyPlace = 'list'): PaneKeyAction {
  if (event.ctrl === true || event.meta === true) {
    return 'pass'
  }

  const { key } = event

  if (key === 'tab') {
    return 'switch'
  }

  if (key === 'space' || key === ' ') {
    return 'page-forward'
  }

  if (key === 'backspace' || key === 'delete') {
    return 'take'
  }

  const isCharacter = [...key].length === 1

  if (!isCharacter) {
    return 'pass'
  }

  // A hotkey ignores Shift, so these do too.
  switch (key.toLowerCase()) {
    case Names.ASK_HOTKEY:
      return 'ask'
    case Names.PAGE_FORWARD_HOTKEY:
      return 'page-forward'
    case Names.PAGE_BACK_HOTKEY:
      return 'page-back'
    case Names.LINE_DOWN_KEY:
      return 'line-down'
    case Names.LINE_UP_KEY:
      return 'line-up'
    case Names.MARK_KEY:
      return place === 'content' ? 'mark' : 'take'
    default:
      return 'take'
  }
}

/**
 * Registers the commits pane: `/commits` and the model's `show` tool open
 * it, the Pane drawing lists the commits over a window on the selected one's
 * content, and the ask button rides commits on the next prompt.
 *
 * Git runs only when a door opens the pane (one `rev-parse`, the default
 * branch probes, one `log`) and when a commit is selected (one `show`).
 *
 * @param on the engine's registrar
 */
export function register(on: On) {
  let host: Host | null = null
  let cwd = ''
  let isOpen = false

  /**
   * False once a fill is refused because the session binds no prompt box
   * (headless, or a surface that draws its own composer): no commit reference
   * can ever be written, so syncs stop trying and included commits ride
   * unwritten.
   */
  let hasPromptBox = true

  /**
   * Whether the box held a commit reference mark when last read: while it
   * does, a reference being edited may come back into shape, so edits and
   * redraws keep syncing even with nothing included.
   */
  let hasReferenceMark = false
  let model: PaneModel = EMPTY_MODEL

  const loads = new Map<string, Promise<void>>()

  /**
   * The commits included to ride the next prompt, by full sha, in the order
   * they were included. Outlives the pane: closing it keeps them, sending the
   * prompt or a new session clears them. `isWritten` says the commit reference
   * is in the prompt box.
   */
  const included = new Map<string, Included>()

  /**
   * Commit references the mod excluded and the next sync takes out of the box;
   * any other reference it does not have, the person may be editing.
   */
  const unwritten = new Set<string>()

  /** The included ranges of a commit's lines. */
  function linesIncludedOf(sha: string | null): IncludedLines[] {
    return [...included.values()].filter(
      (entry): entry is IncludedLines => entry.kind === 'lines' && entry.sha === sha,
    )
  }

  /** Brings the model's included marks in step with `included`. */
  function syncIncluded() {
    model = { ...model, included: [...included.values()] }
  }

  function reset() {
    model = EMPTY_MODEL
    loads.clear()
  }

  async function forget(engine: Host | null) {
    included.clear()
    reset()

    if (engine) {
      await syncBox(engine, 'all').catch(() => undefined)
    }
  }

  async function showCommits(
    engine: Host,
    selection: Git.Selection,
    notes: Readonly<Record<string, string>>,
  ): Promise<{ count: number } | { failed: string }> {
    if ((await Git.toplevelOf(engine.run, cwd)) === null) {
      return { failed: Names.NOT_IN_REPOSITORY_TEXT }
    }

    let commits: Git.Commit[]

    try {
      commits = await Git.logOf(engine.run, cwd, selection)
    } catch (error) {
      return { failed: `git log failed: ${messageOf(error)}` }
    }

    reset()

    const selectedSha = commits[0]?.sha ?? null

    model = {
      ...EMPTY_MODEL,
      label: selection.label,
      commits,
      notes: notesFor(commits, notes),
      selectedSha,
      included: [...included.values()],
    }

    try {
      await engine.openPane({
        id: Names.PANE_ID,
        title: Names.PANE_TITLE,
        focus: true,
        closeOnEscape: true,
      })
    } catch (error) {
      return { failed: `the commits pane did not open: ${messageOf(error)}` }
    }

    isOpen = true

    if (selectedSha !== null) {
      void loadDiff(engine, selectedSha)
    }

    engine.invalidate()

    return { count: commits.length }
  }

  function loadDiff(engine: Host, sha: string): Promise<void> {
    const pending = loads.get(sha)

    if (pending) {
      return pending
    }

    if (model.diffs[sha]?.kind === 'loaded') {
      return Promise.resolve()
    }

    const load = (async () => {
      setDiff(engine, sha, { kind: 'loading' })

      let state: DiffState

      try {
        state = { kind: 'loaded', files: await Git.diffOf(engine.run, cwd, sha) }
      } catch (error) {
        state = { kind: 'failed', error: messageOf(error) }
      }

      setDiff(engine, sha, state)
    })().finally(() => {
      loads.delete(sha)
    })

    loads.set(sha, load)

    return load
  }

  function setDiff(engine: Host, sha: string, state: DiffState) {
    const isListed = model.commits.some(commit => commit.sha === sha)

    if (isListed) {
      model = { ...model, diffs: { ...model.diffs, [sha]: state } }
      engine.invalidate()
    }
  }

  /**
   * Selects a commit and, unless the focus ring is what brought it, parks
   * the ring on its row so Tab and the highlight continue from there.
   */
  function select(engine: Host, sha: string, source: 'ring' | 'other') {
    const commit = model.commits.find(candidate => candidate.sha === sha)

    if (!commit || sha === model.selectedSha) {
      return
    }

    model = {
      ...model,
      selectedSha: sha,
      top: 0,
      cursor: model.cursor === null ? null : 0,
      anchor: null,
    }
    engine.invalidate()
    void loadDiff(engine, sha)

    if (source === 'other') {
      focusSelectedRow(engine)
    }
  }

  /** Parks the focus ring on the selected commit's row, where the pane has the keys. */
  function focusSelectedRow(engine: Host) {
    const commit = model.commits.find(candidate => candidate.sha === model.selectedSha)

    if (commit) {
      void engine
        .focus({ requestId: Names.PANE_ID, key: commitKeyOf(commit) })
        .catch(() => undefined)
    }
  }

  /** Moves the selection by `delta` rows, stopping at either end. */
  function selectBy(engine: Host, delta: number) {
    const count = model.commits.length
    const at = model.commits.findIndex(commit => commit.sha === model.selectedSha)

    if (count === 0 || at < 0) {
      return
    }

    const index = Math.max(0, Math.min(count - 1, at + delta))
    const next = model.commits[index]

    if (next) {
      select(engine, next.sha, 'other')
    }
  }

  async function toggleAsk(engine: Host, sha: string) {
    const commit = model.commits.find(candidate => candidate.sha === sha)

    if (!commit) {
      return
    }

    const entry = included.get(sha)

    if (entry) {
      await exclude(engine, entry)

      return
    }

    await loadDiff(engine, sha)

    if (!model.commits.some(candidate => candidate.sha === sha)) {
      return
    }

    const state = model.diffs[sha]
    const files = state?.kind === 'loaded' ? state.files : []

    for (const entry of linesIncludedOf(sha)) {
      included.delete(entry.key)
      unwritten.add(entry.commitReference)
    }

    included.set(sha, {
      key: sha,
      kind: 'commit',
      sha,
      short: commit.short,
      commitReference: commitReferenceOf(commit.short),
      text: askTextOf(commit, files),
      isWritten: false,
    })
    syncIncluded()
    engine.invalidate()
    await syncBox(engine).catch(() => undefined)
  }

  /**
   * Includes a range of the selected commit's content lines, as a drag over
   * the diff region posted it or the keys marked it, and writes its commit
   * reference.
   */
  async function includeLines(engine: Host, from: number, to: number) {
    const commit = model.commits.find(candidate => candidate.sha === model.selectedSha)

    if (!commit) {
      return
    }

    const start = Math.max(0, from)
    const chosen = contentLinesOf(model).slice(start, Math.max(0, to) + 1)

    if (chosen.length === 0) {
      return
    }

    const range: LineRange = { from: start, to: start + chosen.length - 1 }
    const key = `${commit.sha}:${range.from}-${range.to}`

    if (included.has(key)) {
      return
    }

    included.set(key, {
      key,
      kind: 'lines',
      sha: commit.sha,
      short: commit.short,
      commitReference: linesCommitReferenceOf(commit.short, range),
      text: linesTextOf(commit, chosen),
      isWritten: false,
      range,
    })
    syncIncluded()
    engine.invalidate()
    await syncBox(engine).catch(() => undefined)
  }

  /** Excludes the included range of the selected commit that holds a content line. */
  async function excludeLinesAt(engine: Host, at: number) {
    const entry = linesIncludedOf(model.selectedSha).find(
      candidate => at >= candidate.range.from && at <= candidate.range.to,
    )

    if (entry) {
      await exclude(engine, entry)
    }
  }

  async function exclude(engine: Host, entry: Included) {
    included.delete(entry.key)
    unwritten.add(entry.commitReference)
    syncIncluded()
    engine.invalidate()
    await syncBox(engine).catch(() => undefined)
  }

  /**
   * Scrolls the content by whole windows, forward for a positive count. While
   * the content has the keys its cursor moves by as much, and the window with
   * it.
   */
  function pageBy(engine: Host, pages: number) {
    const rows = pages * windowOf(model).visible

    if (model.cursor !== null) {
      moveCursor(rows)
      engine.invalidate()

      return
    }

    if (setTop(model.top + rows)) {
      engine.invalidate()
    }
  }

  /**
   * Hands the keys to the content: its cursor starts on the window's first
   * line.
   *
   * @returns whether the list had them
   */
  function enterContent(): boolean {
    if (model.cursor !== null) {
      return false
    }

    model = { ...model, cursor: windowOf(model).top, anchor: null }

    return true
  }

  /** Hands the keys back to the list and drops the cursor and any mark. */
  function leaveContent() {
    model = { ...model, cursor: null, anchor: null }
  }

  /**
   * Moves the content's cursor by lines, clamped to the content, and the
   * window as far as it takes to keep the cursor in it.
   */
  function moveCursor(by: number) {
    const { lines, visible, top } = windowOf(model)
    const last = Math.max(0, lines.length - 1)
    const cursor = Math.max(0, Math.min(last, (model.cursor ?? top) + by))
    const firstTopShowing = cursor - visible + 1
    const nextTop = cursor < top ? cursor : Math.max(top, firstTopShowing)

    model = { ...model, cursor, top: nextTop }
  }

  /**
   * Starts marking a range at the cursor, or drops the one being marked.
   * Nothing while the list has the keys.
   */
  function toggleMark(engine: Host) {
    if (model.cursor !== null) {
      model = { ...model, anchor: model.anchor === null ? model.cursor : null }
      engine.invalidate()
    }
  }

  /**
   * What an arrow, `j` or `k` does: moves the selection a row while the list
   * has the keys, the cursor a line while the content does.
   */
  function lineBy(engine: Host, delta: number) {
    if (model.cursor === null) {
      selectBy(engine, delta)

      return
    }

    moveCursor(delta)
    engine.invalidate()
  }

  /** What Tab does: hands the keys to the content, or back to the list. */
  function switchKeys(engine: Host) {
    if (!enterContent()) {
      leaveContent()
    }

    engine.invalidate()
  }

  /**
   * What `a` does: includes the lines being marked, or with none includes or
   * excludes the selected commit.
   */
  async function ask(engine: Host) {
    const marked = model.anchor === null ? null : markedOf(model)

    if (marked !== null) {
      model = { ...model, anchor: null }
      await includeLines(engine, marked.from, marked.to)

      return
    }

    if (model.selectedSha !== null) {
      await toggleAsk(engine, model.selectedSha)
    }
  }

  /**
   * Places the content window's first row, clamped to the content.
   *
   * @returns whether it moved
   */
  function setTop(top: number): boolean {
    const clamped = Math.max(0, Math.min(windowOf(model).maxTop, top))

    if (clamped === model.top) {
      return false
    }

    const visible = windowOf(model).visible
    const cursor =
      model.cursor === null
        ? null
        : Math.max(clamped, Math.min(clamped + visible - 1, model.cursor))

    model = { ...model, top: clamped, cursor }

    return true
  }

  let syncing: Promise<void> = Promise.resolve()

  /**
   * Brings the prompt box in step with `included`, in one read and at most one
   * write: an entry whose written commit reference the person deleted is
   * dropped, the commit references of entries no longer included leave the box,
   * and the commit references not yet in it are appended. On including and
   * excluding, at a redraw or a close for a commit reference a refused fill
   * left behind (a dialog held the keys), and at a fresh load for commit
   * references of a module state that is gone. Nothing is done once the session
   * is known to have no prompt box. Syncs run one after another, so a redraw
   * during an inclusion's own sync cannot append the same commit reference
   * twice.
   */
  function syncBox(engine: Host, strip: 'excluded' | 'all' = 'excluded'): Promise<void> {
    const run = syncing.then(() => syncBoxNow(engine, strip))

    syncing = run.catch(() => undefined)

    return run
  }

  async function syncBoxNow(engine: Host, strip: 'excluded' | 'all') {
    if (!hasPromptBox) {
      return
    }

    const box = await engine.promptRead()

    hasReferenceMark = box.text.includes(REFERENCE_MARK)
    reconcileIncluded(engine, box.text)

    const isReadBack = strip === 'excluded' && readBack(engine, box)
    const commitReferences = new Set([...included.values()].map(entry => entry.commitReference))

    // Only what the mod excluded leaves the box, or everything after a fresh
    // load or a new session: a reference the person is editing stays.
    const kept = box.text.replace(COMMIT_REFERENCE_PATTERN, match => {
      const commitReference = match.trimEnd()
      const isStripped =
        !commitReferences.has(commitReference) && (strip === 'all' || unwritten.has(commitReference))

      return isStripped ? '' : match
    })
    const pending = [...included.values()].filter(entry => !entry.isWritten)

    unwritten.clear()

    if (kept === box.text && pending.length === 0 && !isReadBack) {
      return
    }

    const appended = pending.map(entry => `${entry.commitReference} `).join('')
    const lead = appended === '' || kept === '' || /\s$/.test(kept) ? '' : ' '
    const text = `${kept}${lead}${appended}`

    // The whole text is written, not only what is appended, so the runs
    // repaint every commit reference: a fill's runs replace the last ones.
    const filled = await engine.promptFill({
      text,
      mode: 'replace',
      decorations: commitReferenceDecorationsOf(text, commitReferences),
    })

    if (filled.isFilled) {
      for (const entry of pending) {
        entry.isWritten = true
      }
    } else if (filled.refusal === 'no_composer') {
      hasPromptBox = false
    }
  }

  /**
   * Drops the included commits whose written commit reference is no longer in
   * the prompt's text, so the gutter agrees with the box: on each edit the
   * person makes, and at each sync as a backstop.
   */
  function reconcileIncluded(engine: Host, text: string) {
    const gone = [...included.values()].filter(
      entry => entry.isWritten && !commitReferencesIn(text).includes(entry.commitReference),
    )

    if (gone.length > 0) {
      for (const entry of gone) {
        included.delete(entry.key)
      }

      syncIncluded()
      engine.invalidate()
    }
  }

  function hasWritten(): boolean {
    return [...included.values()].some(entry => entry.isWritten)
  }

  function writtenCommitReferences(): Set<string> {
    return new Set(
      [...included.values()].filter(entry => entry.isWritten).map(entry => entry.commitReference),
    )
  }

  /**
   * Makes the included range of lines whose commit reference is `lines` the
   * whole commit, as `a` includes it: the commit's ranges are dropped and its
   * commit reference is the one the edit writes. False, changing nothing,
   * when the commit is not in the listing to build its block from.
   */
  function promoteToWhole(engine: Host, lines: string): boolean {
    const entry = [...included.values()].find(candidate => candidate.commitReference === lines)
    const commit = entry && model.commits.find(candidate => candidate.sha === entry.sha)

    if (!entry || !commit) {
      return false
    }

    for (const other of linesIncludedOf(commit.sha)) {
      included.delete(other.key)
    }

    includeWritten(engine, commit)

    return true
  }

  /**
   * Includes a whole commit whose commit reference is already in the box. Its
   * block is built from the loaded diff, or rebuilt once the diff loads.
   */
  function includeWritten(engine: Host, commit: Git.Commit) {
    const state = model.diffs[commit.sha]
    const whole: Included = {
      key: commit.sha,
      kind: 'commit',
      sha: commit.sha,
      short: commit.short,
      commitReference: commitReferenceOf(commit.short),
      text: askTextOf(commit, state?.kind === 'loaded' ? state.files : []),
      isWritten: true,
    }

    included.set(commit.sha, whole)

    if (state?.kind !== 'loaded') {
      void loadDiff(engine, commit.sha).then(() => {
        const loaded = model.diffs[commit.sha]

        if (loaded?.kind === 'loaded' && included.get(commit.sha) === whole) {
          whole.text = askTextOf(commit, loaded.files)
        }
      })
    }

    syncIncluded()
    engine.invalidate()
  }

  /**
   * Includes what the well-formed commit references in the box name and the
   * mod does not have: a reference the person edited back into shape, such as
   * a range changed from `3-6` to `3-7`. One the cursor still stands at the end
   * of is being typed and waits. One naming a commit not in the listing, a
   * range of a commit whose diff is not loaded yet (the load syncs again), a
   * range past its content, or a range of a commit included whole, stays text.
   *
   * @returns whether it included anything
   */
  function readBack(engine: Host, box: PromptBox): boolean {
    const written = writtenCommitReferences()
    let isIncluded = false

    for (const span of referenceSpansIn(box.text)) {
      const isSettled =
        written.has(span.commitReference) || unwritten.has(span.commitReference)

      if (isSettled || box.cursor === span.end) {
        continue
      }

      const short = box.text.slice(span.start + 2, span.shaEnd)
      const commit = model.commits.find(candidate => candidate.short === short)

      if (!commit || included.has(commit.sha)) {
        continue
      }

      if (span.shaEnd === span.end) {
        if (linesIncludedOf(commit.sha).length === 0) {
          includeWritten(engine, commit)
          isIncluded = true
        }

        continue
      }

      if (model.diffs[commit.sha]?.kind !== 'loaded') {
        void loadDiff(engine, commit.sha).then(() => syncBox(engine).catch(() => undefined))

        continue
      }

      const [from = NaN, to = NaN] = box.text
        .slice(span.shaEnd + 1, span.end)
        .split('-')
        .map(Number)
      const lines = contentLinesFor(model, commit.sha)

      if (!(from <= to && to < lines.length)) {
        continue
      }

      const range: LineRange = { from, to }
      const key = `${commit.sha}:${from}-${to}`

      included.set(key, {
        key,
        kind: 'lines',
        sha: commit.sha,
        short: commit.short,
        commitReference: span.commitReference,
        text: linesTextOf(commit, lines.slice(from, to + 1)),
        isWritten: true,
        range,
      })
      isIncluded = true
    }

    if (isIncluded) {
      syncIncluded()
      engine.invalidate()
    }

    return isIncluded
  }

  async function closePane(engine: Host) {
    await engine.closePane({ id: Names.PANE_ID })
    isOpen = false
  }

  on('session.start', async ($, e, next) => {
    cwd = e.cwd
    hasPromptBox = true

    const engine: Host = {
      run: (argv, init) => $.process.run(argv, init),
      openPane: pane => $.ui.open(pane),
      closePane: pane => $.ui.close(pane),
      invalidate: () => $.ui.invalidate('ui.render'),
      uiLog: text => $.ui.log(text),
      registerCommand: spec => $.command.register(spec),
      registerTool: spec => $.tool.register(spec),
      focus: args => $.ui.focus(args),
      panes: () => $.ui.panes(),
      surfaces: () => $.session.surfaces(),
      promptRead: () => $.prompt.read(),
      promptFill: args => $.prompt.fill(args),
    }

    try {
      const [, { tool }] = await Promise.all([
        engine.registerCommand({
          name: Names.COMMAND_NAME,
          description: Names.COMMAND_DESCRIPTION,
          argumentHint: Names.ARGUMENT_HINT,
        }),
        engine.registerTool({
          name: Names.TOOL_NAME,
          description: Names.TOOL_DESCRIPTION,
          inputSchema: TOOL_INPUT_SCHEMA,
        }),
        engine.registerTool({
          name: Names.CLOSE_TOOL_NAME,
          description: Names.CLOSE_TOOL_DESCRIPTION,
        }),
      ])

      if (tool !== Names.TOOL_FULL_NAME) {
        engine.uiLog(
          `${Names.PLUGIN_NAME}: the tool registered as ${tool}, not ` +
            `${Names.TOOL_FULL_NAME}; the model's calls will not be answered`,
        )
      }

      host = engine
    } catch (error) {
      engine.uiLog(`${Names.PLUGIN_NAME}: not registered: ${messageOf(error)}`)
    }

    await clearStale(engine).catch(() => undefined)

    return next(e)
  })

  /**
   * On a load after a reload or a worker respawn the module's state is
   * fresh while the engine may still show the pane and the prompt may still
   * hold commit references: closes the one and strips the others.
   */
  async function clearStale(engine: Host) {
    const panes = await engine.panes()

    if (panes.some(pane => pane.id === Names.PANE_ID)) {
      await engine.closePane({ id: Names.PANE_ID })
    }

    await syncBox(engine, 'all')
  }

  /**
   * Whether a remote surface that docks the pane draws the session.
   * `presentation.isFullscreen` reports the terminal's layout alone, and is
   * false in a session the desktop app runs. The roster is read on each call
   * rather than kept from `session.attach`, which a reloaded module never sees.
   * Mobile draws no pane.
   */
  async function hasDockingSurface(engine: Host): Promise<boolean> {
    const surfaces = await engine.surfaces()

    return surfaces.some(surface => surface !== 'terminal' && surface !== 'mobile')
  }

  // A literal, not Names.COMMAND_NAME: the engine's scan reads literal names here to decide which
  // slash commands typed at startup must wait for this module, and a constant it cannot read makes
  // every early command wait.
  on('command.run', { command: 'commits' }, async ($, e, next) => {
    if (!host) {
      return next(e)
    }

    const engine = host

    if (!e.presentation.isFullscreen && !(await hasDockingSurface(engine))) {
      return { text: Names.NEEDS_FULLSCREEN_TEXT }
    }

    if (isOpen) {
      await closePane(engine)
      reset()

      return { text: Names.PANEL_HIDDEN_TEXT }
    }

    const args = e.args.trim()
    const revisions = args === '' ? [] : Git.revisionsOf(args)

    if (revisions === null) {
      return {
        text: `${Names.COMMAND_NAME}: not a revision range: ${lineOf(args)}`,
      }
    }

    const selection =
      revisions.length === 0
        ? await Git.branchSelectionOf(engine.run, cwd)
        : Git.rangeSelectionOf(revisions)

    const shown = await showCommits(engine, selection, {})

    if ('failed' in shown) {
      return { text: shown.failed }
    }

    return {
      text: `${Names.PANEL_SHOWN_TEXT}: ${Names.countOf(shown.count)} in ${selection.label}`,
      context: [orientationOf(selection.label, shown.count)],
    }
  })

  on('tool.call', { tool: Names.TOOL_FULL_NAME }, async ($, e, next) => {
    if (!host) {
      return next(e)
    }

    const engine = host

    if (e.agentId !== undefined) {
      return { deny: Names.MAIN_LOOP_ONLY_TEXT }
    }

    const input = showInputOf(e)

    if (typeof input === 'string') {
      return { deny: input }
    }

    const selection =
      input.selection ?? (await Git.branchSelectionOf(engine.run, cwd))

    const shown = await showCommits(engine, selection, input.notes)

    if ('failed' in shown) {
      return { deny: shown.failed }
    }

    return {
      result:
        `Showing ${Names.countOf(shown.count)} (${selection.label}) in the ` +
        `commits pane. ${orientationOf(selection.label, shown.count)}`,
    }
  })

  on('tool.call', { tool: Names.CLOSE_TOOL_FULL_NAME }, async ($, e, next) => {
    if (!host) {
      return next(e)
    }

    if (!isOpen) {
      return { result: 'The commits pane was not open.' }
    }

    await closePane(host)
    reset()

    return { result: 'Closed the commits pane.' }
  })

  /**
   * The row the ring is meant for when it leaves the list at either end:
   * the last row from the first, the first from the last, else none.
   */
  function wrapTargetOf(): Git.Commit | null {
    const at = model.commits.findIndex(commit => commit.sha === model.selectedSha)
    const last = model.commits.length - 1

    if (at < 0 || last < 1) {
      return null
    }

    return at === 0 ? (model.commits[last] ?? null) : at === last ? (model.commits[0] ?? null) : null
  }

  on('ui.focus', { requestId: Names.PANE_ID }, ($, e, next) => {
    const engine = host

    if (!engine || e.origin.kind !== 'person') {
      return next(e)
    }

    const isOwn = e.plugin === Names.PLUGIN_NAME
    const landed = isOwn ? commitOfKey(e.element, model.commits) : null

    if (landed) {
      select(engine, landed.sha, 'ring')

      return next(e)
    }

    const isCarrier = isOwn && e.element !== undefined && CARRIER_KEYS.includes(e.element)
    const wrap = isCarrier || !isOwn ? wrapTargetOf() : null

    if (!wrap) {
      return next(e)
    }

    if (isCarrier) {
      select(engine, wrap.sha, 'ring')

      return next({ ...e, element: commitKeyOf(wrap) })
    }

    select(engine, wrap.sha, 'other')

    return {}
  })

  on('ui.scroll', { requestId: Names.PANE_ID }, ($, e, next) => {
    if (e.origin.kind !== 'person' || !host) {
      return next(e)
    }

    const { visible, maxTop } = windowOf(model)
    const size = Math.abs(e.by)
    const isWheel = e.pointer !== undefined

    // An arrow moves one row and carries no pointer: it moves the selection,
    // or the cursor while the content has the keys, and the wheel and the
    // page keys scroll the content.
    if (!isWheel && size === 1 && e.bodyRows > 1) {
      lineBy(host, Math.sign(e.by))

      return {}
    }

    const isEnd = !isWheel && size >= e.contentRows && e.contentRows > e.bodyRows
    const isPage = !isWheel && !isEnd && size >= e.bodyRows

    const step = isWheel
      ? size * WHEEL_ROWS
      : isEnd
        ? maxTop
        : isPage
          ? visible
          : size

    if (setTop(model.top + Math.sign(e.by) * step)) {
      host.invalidate()
    }

    return {}
  })

  // The terminal raises this before the pane's hotkeys or the composer see the
  // key, and lets it go on unanswered after 50 ms, so the ask is not awaited.
  // The desktop app raises none; the header's hidden hotkey Buttons serve it.
  on('ui.key', { component: 'Pane', requestId: Names.PANE_ID }, ($, e, next) => {
    const engine = host

    if (!engine) {
      return next(e)
    }

    switch (paneKeyActionOf(e, model.cursor === null ? 'list' : 'content')) {
      case 'ask':
        void ask(engine).catch(() => undefined)

        return {}
      case 'switch':
        switchKeys(engine)

        return {}
      case 'line-down':
        lineBy(engine, 1)

        return {}
      case 'line-up':
        lineBy(engine, -1)

        return {}
      case 'mark':
        toggleMark(engine)

        return {}
      case 'page-forward':
        pageBy(engine, 1)

        return {}
      case 'page-back':
        pageBy(engine, -1)

        return {}
      case 'take':
        return {}
      case 'pass':
        return next(e)
    }
  })

  on('ui.message', { requestId: Names.PANE_ID, element: 'diff' }, async ($, e, next) => {
    const engine = host
    const post = postOf(e.data)

    if (!engine || !post) {
      return next(e)
    }

    switch (post.kind) {
      case 'focus':
        if (enterContent()) {
          engine.invalidate()
        }
        break
      case 'line':
        lineBy(engine, post.by)
        break
      case 'page':
        pageBy(engine, post.by)
        break
      case 'mark':
        toggleMark(engine)
        break
      case 'switch':
        switchKeys(engine)

        if (model.cursor === null) {
          focusSelectedRow(engine)
        }
        break
      case 'ask':
        await ask(engine)
        break
      case 'click':
        await excludeLinesAt(engine, post.at)
        break
      case 'select':
        await includeLines(engine, post.from, post.to)
        break
    }

    return { props: clientPropsOf(model) }
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== Names.PANE_ID || !host || e.surface === 'mobile') {
      return next(e)
    }

    const engine = host
    const table = await $.ui.resolve(e)
    const { Box, Text, Button } = table
    const Client = 'Client' in table ? table.Client : undefined

    // While the composer holds the keys the person may have edited the box,
    // and a commit reference a refused fill left behind can be written now.
    if (!e.props.isFocused && (included.size > 0 || hasReferenceMark)) {
      await syncBox(engine).catch(() => undefined)
    }

    model = {
      ...model,
      isListPressable: e.props.isFocused || e.surface !== 'terminal',
      bodyRows: e.props.scroll.bodyRows,
      bodyColumns: e.props.bodyColumns,
    }

    return paneView({ Box, Text, Button, ...(Client ? { Client } : {}) }, model, {
      select: sha => select(engine, sha, 'other'),
      selectBy: delta => selectBy(engine, delta),
      pageBy: pages => pageBy(engine, pages),
      ask: () => ask(engine),
      lineBy: delta => lineBy(engine, delta),
      mark: () => toggleMark(engine),
    })
  })

  on('ui.close', { id: Names.PANE_ID }, async ($, e, next) => {
    const result = await next(e)

    if (result.deny === undefined) {
      isOpen = false
      reset()

      if (host && included.size > 0) {
        await syncBox(host).catch(() => undefined)
      }
    }

    return result
  })

  on('command.run', { command: ['clear', 'resume'] }, async ($, e, next) => {
    const result = await next(e)

    if (host && isOpen) {
      await closePane(host).catch(() => undefined)
    }

    await forget(host)

    return result
  })

  on('prompt.edit', async ($, e, next) => {
    const engine = host

    hasReferenceMark = e.text.includes(REFERENCE_MARK) || e.inputText.includes(REFERENCE_MARK)

    if (!engine || (!hasWritten() && !hasReferenceMark)) {
      return next(e)
    }

    const change = referenceEditOf(e, writtenCommitReferences())
    // An edit passed on keeps the runs the hooks beneath painted; one this
    // hook rewrites has none of theirs.
    let box: PromptBox & { decorations?: PromptDecoration[] }

    if (change === null) {
      box = await next(e)
    } else if (change.kind === 'move') {
      // answered without next: the cursor lands at the reference's edge
      box = { text: e.text, cursor: change.at }
    } else if (change.kind === 'whole' && promoteToWhole(engine, change.lines)) {
      const inputText = `${change.commitReference} `

      box = withoutOtherLines(
        {
          text: `${e.text.slice(0, change.start)}${inputText}${e.text.slice(change.end)}`,
          cursor: change.start + inputText.length,
        },
        change.commitReference,
      )
    } else {
      box = {
        text: `${e.text.slice(0, change.start)}${e.text.slice(change.end)}`,
        cursor: change.start,
      }
    }

    reconcileIncluded(engine, box.text)
    readBack(engine, box)

    // Each edit's answer replaces the runs the box paints, so the commit
    // references are painted again on every edit.
    const decorations = [
      ...(box.decorations ?? []),
      ...commitReferenceDecorationsOf(box.text, writtenCommitReferences()),
    ]

    return { ...box, decorations }
  })

  on('prompt.submit', async ($, e, next) => {
    const engine = host

    if (!engine || included.size === 0) {
      return next(e)
    }

    let text = e.text
    const blocks: string[] = []

    for (const entry of included.values()) {
      const commitReference = entry.commitReference
      const isKept = !entry.isWritten || commitReferencesIn(text).includes(commitReference)

      if (isKept) {
        text = withoutCommitReference(text, commitReference)
        blocks.push(entry.text)
      }
    }

    const result =
      blocks.length === 0
        ? await next(e)
        : await next({
            ...e,
            text: text.trim() === '' ? COMMIT_REFERENCES_ONLY_TEXT : text,
            context: [...(e.context ?? []), ...blocks],
          })

    if (result.drop === undefined) {
      included.clear()
      syncIncluded()
      engine.invalidate()
    }

    return result
  })
}

/**
 * What the diff region posted, checked field by field, or null for anything
 * else.
 */
function postOf(data: unknown): DiffClientPost | null {
  if (typeof data !== 'object' || data === null) {
    return null
  }

  const kind: unknown = Reflect.get(data, 'kind')
  const num = (name: string): number | null => {
    const value: unknown = Reflect.get(data, name)

    return typeof value === 'number' && Number.isInteger(value) ? value : null
  }

  if (kind === 'line' || kind === 'page') {
    const by = num('by')

    return by === 1 || by === -1 ? { kind, by } : null
  }

  if (kind === 'ask' || kind === 'mark' || kind === 'switch' || kind === 'focus') {
    return { kind }
  }

  if (kind === 'click') {
    const at = num('at')

    return at === null ? null : { kind, at }
  }

  if (kind === 'select') {
    const from = num('from')
    const to = num('to')

    return from === null || to === null ? null : { kind, from, to }
  }

  return null
}

/**
 * The text with every copy of a commit reference and the space after it removed.
 *
 * @param text the prompt's text
 * @param commitReference the commit reference
 * @returns the text without it
 */
export function withoutCommitReference(text: string, commitReference: string): string {
  return text.replace(COMMIT_REFERENCE_PATTERN, match =>
    match.trimEnd() === commitReference ? '' : match,
  )
}

/**
 * The model's `show` input checked field by field: a range or a list of
 * commits with notes, never both; or the reason it is refused.
 *
 * @param e the tool call, its input as own fields
 * @returns the input, or the refusal
 */
function showInputOf(e: object): ShowInput | string {
  const raw: Record<string, unknown> = { ...e }
  const { range, commits } = raw

  if (range !== undefined && typeof range !== 'string') {
    return 'range must be a string'
  }

  const revisions = range === undefined ? undefined : Git.revisionsOf(range)

  if (revisions === null) {
    return `not a revision range: ${lineOf(String(range))}`
  }

  if (commits !== undefined && !Array.isArray(commits)) {
    return 'commits must be an array of { sha, note? }'
  }

  const shas: string[] = []
  const notes: Record<string, string> = {}

  for (const item of commits ?? []) {
    if (typeof item !== 'object' || item === null) {
      return 'each commit is an object with a sha'
    }

    const sha: unknown = Reflect.get(item, 'sha')
    const note: unknown = Reflect.get(item, 'note')

    if (typeof sha !== 'string' || !/^[0-9a-f]{4,40}$/i.test(sha)) {
      return `not a sha: ${lineOf(String(sha))}`
    }

    if (note !== undefined && typeof note !== 'string') {
      return 'a note is a string'
    }

    shas.push(sha)

    if (note !== undefined && note.trim() !== '') {
      notes[sha.toLowerCase()] = lineOf(note).slice(0, NOTE_MAX_CHARS)
    }
  }

  if (revisions !== undefined && shas.length > 0) {
    return 'give either range or commits, not both'
  }

  const selection =
    revisions !== undefined
      ? Git.rangeSelectionOf(revisions)
      : shas.length > 0
        ? Git.commitsSelectionOf(shas)
        : null

  return { selection, notes }
}

/**
 * The notes by each listed commit's full sha, from notes keyed by the sha
 * or a prefix of it as the model gave it.
 */
function notesFor(
  commits: readonly Git.Commit[],
  given: Readonly<Record<string, string>>,
): Record<string, string> {
  const notes: Record<string, string> = {}

  for (const commit of commits) {
    const key = Object.keys(given).find(prefix =>
      commit.sha.toLowerCase().startsWith(prefix),
    )

    if (key !== undefined) {
      notes[commit.sha] = given[key] ?? ''
    }
  }

  return notes
}

/** A hidden note the model reads once the pane is open, whichever door opened it. */
function orientationOf(label: string, count: number): string {
  return (
    `The commits pane is open beside the transcript, listing ` +
    `${Names.countOf(count)} (${label}). The user can select a commit and press ` +
    `${Names.ASK_HOTKEY} to attach its message and diff to their next prompt, ` +
    `shown in their prompt as "${commitReferenceOf('<sha>')}", or drag over lines of it ` +
    `to attach those lines alone, shown as "${commitReferenceTextOf('<sha>:<from>-<to>')}"; a whole ` +
    `commit's attachment begins "${Names.ATTACHED_LEAD}" and wraps a <commit> element, ` +
    `a lines attachment "${Names.ATTACHED_LEAD_LINES} lines of commit" and wraps ` +
    `<commit-lines>. Escape closes the pane while it has the ` +
    `keys, as does /commits again; the ${Names.CLOSE_TOOL_FULL_NAME} tool ` +
    `closes it too.`
  )
}

/** Text the model or the user typed, safe on one transcript line. */
function lineOf(text: string): string {
  return Git.sanitize(text).replace(/\s+/g, ' ').trim()
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
