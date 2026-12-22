import type { On, RenderInput } from 'claude-code'
import { describe, expect, test, tier } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

tier('user')

const PLUGIN = 'pinned'
const PANE_ID = 'pinned'

/** The pane docked beside the transcript, forty columns wide. */
const PANE: RenderInput<'Pane'> = {
  component: 'Pane',
  surface: 'terminal',
  requestId: PANE_ID,
  viewport: { columns: 160, rows: 40 },
  props: {
    title: 'Pinned',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
}

/** A block of a reply as the transcript draws it. */
function replyOf(id: string, text: string): RenderInput<'AssistantMessage'> {
  return {
    component: 'AssistantMessage',
    surface: 'terminal',
    requestId: id,
    props: { text, isFirstOfReply: true },
  }
}

/**
 * The world beneath the mod: the engine's own drawing of a message, the
 * conversation's rows, a small model that answers every summary alike, and
 * the calls the mod makes kept.
 */
function worldOf(on: On, rows: readonly { uuid: string; role: 'user' | 'assistant'; text: string }[] = []) {
  const opened: string[] = []
  const closed: string[] = []
  const toasts: string[] = []
  const copied: string[] = []
  const asked: string[] = []
  const world = { opened, closed, toasts, copied, asked, summary: 'A summary' }

  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('ui.open', ($, e) => {
    opened.push(e.id)

    return { value: { isPlaced: true as const } }
  })
  on('ui.close', ($, e) => {
    closed.push(e.id)

    return { value: undefined }
  })
  on('ui.panes', () => ({
    value:
      opened.length > closed.length
        ? [{ id: PANE_ID, title: 'Pinned', isShown: true, isFocused: false, isPlaced: true }]
        : [],
  }))
  on('ui.toast', ($, e) => {
    toasts.push(String(e.text))

    return { value: undefined }
  })
  on('ui.copy', ($, e) => {
    copied.push(e.text)

    return { value: { isCopied: true as const } }
  })
  // The rows the read asks for: those after one, or the newest.
  on('session.messages', ($, e) => {
    const from = e.after === undefined ? 0 : rows.findIndex(row => row.uuid === e.after) + 1

    return { value: rows.slice(from).map(row => ({ ...row, toolUses: [] })) }
  })
  on('model.complete', ($, e) => {
    asked.push(String(e.prompt))

    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }

    return { value: { isAnswered: true as const, text: world.summary, usage } }
  })

  // The engine's own drawing of a message, which the mod draws its mark around.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine row</Text>
  })

  return world
}

async function startedWorldOf($: Engine, on: On, rows?: Parameters<typeof worldOf>[1]) {
  const world = worldOf(on, rows)

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })

  return world
}

const RUN = {
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const

/** The person's own message as the transcript draws it. */
function promptOf(id: string, text: string, kind = 'composer'): RenderInput<'UserMessage'> {
  return {
    component: 'UserMessage',
    surface: 'terminal',
    requestId: id,
    props: { text, origin: { kind }, isExpanded: true },
  } as RenderInput<'UserMessage'>
}

/** Pins a reply by a click on its mark. */
async function pinReply($: Engine, id: string, text: string): Promise<void> {
  const message = await $.ui.mount({ plugin: PLUGIN, ...replyOf(id, text) })

  await message.press({ key: 'pin' })
  await message.unmount()
}

async function drawnPane($: Engine): Promise<string> {
  return JSON.stringify(await $.ui.render(PANE))
}

/** The pane mounted, its list of folded pins sized as the pane lays it out. */
async function mountedPaneOf($: Engine, pins: number) {
  const pane = await $.ui.mount({ plugin: PLUGIN, ...PANE, surface: 'terminal' })

  await pane.resize({ columns: 40, rows: pins * 4 - 1, in: 'folded' })

  return pane
}

describe('pinned', () => {
  test("a click on a reply's mark pins it, and the pane lists it under its summary", async ($, on) => {
    const world = await startedWorldOf($, on)

    const message = await $.ui.mount({ plugin: PLUGIN, ...replyOf('m1', '# A heading\n\nSome text.') })

    expect(await message.find({ type: 'Text', text: /engine row/ }), "the engine's row is kept").toBeDefined()

    await message.press({ key: 'pin' })

    expect(world.asked, 'the summary is asked of the text, quoted').toEqual([
      '<message>\n# A heading\n\nSome text.\n</message>',
    ])

    const pane = await drawnPane($)

    expect(pane).toContain('1 pinned')
    expect(pane).toContain('A summary')
    expect(pane).toContain('# A heading')

    await message.unmount()
  })

  test('on the desktop each message has its mark to its left, always shown', async ($, on) => {
    await startedWorldOf($, on)

    for (const [input, color] of [
      [replyOf('m1', 'Some text.'), '#ea580c'],
      [promptOf('u1', 'Please do this.', 'sdk'), '#3b82f6'],
    ] as const) {
      const desktop = { ...input, surface: 'desktop' } as typeof input
      const unpinned = JSON.stringify(await $.ui.render(desktop))

      expect(unpinned, "the engine's row is kept").toContain('engine row')
      expect(unpinned).toContain('"key":"pin"')
      expect(unpinned.indexOf('"key":"pin"'), 'before the row').toBeLessThan(unpinned.indexOf('engine row'))
      expect(unpinned, "by the message's first line").toContain('"alignItems":"flex-start"')
      expect(unpinned, 'shown without the pointer').not.toContain('"display":"none"')
      expect(unpinned, 'not over the text').not.toContain('"position":"absolute"')

      const message = await $.ui.mount({ plugin: PLUGIN, ...desktop })

      await message.press({ key: 'pin' })
      await message.unmount()

      expect(JSON.stringify(await $.ui.render(desktop))).toContain(`"color":"${color}"`)
    }

    expect(await drawnPane($)).toContain('2 pinned')

    const notice = { ...promptOf('n1', 'A task ended.', 'task-notification'), surface: 'desktop' }

    expect(
      JSON.stringify(await $.ui.render(notice as RenderInput<'UserMessage'>)),
      "no mark on a notification's row",
    ).not.toContain('"key":"pin"')
  })

  test('on the desktop a lone folded pin stays a card, several are draggable, and none has the control that scrolls', async ($, on) => {
    await startedWorldOf($, on)
    await pinReply($, 'm1', 'The message body')

    const desktop = { ...PANE, surface: 'desktop' } as RenderInput<'Pane'>
    const open = JSON.stringify(await $.ui.render(desktop))

    expect(open).toContain('The message body')
    expect(open).not.toContain('"key":"show:m1"')

    const pane = await $.ui.mount({ plugin: PLUGIN, ...desktop, surface: 'desktop' })

    await pane.press({ key: 'fold:m1' })

    const folded = JSON.stringify(await $.ui.render(desktop))

    expect(folded, 'the card keeps its line').toContain('A summary')
    expect(folded).toContain('"key":"fold:m1"')
    expect(folded).not.toContain('The message body')
    expect(folded).not.toContain('"type":"Client"')

    await pinReply($, 'm2', 'Another body')
    await pane.redraw()
    await pane.press({ key: 'fold:m2' })

    const several = JSON.stringify(await $.ui.render(desktop))

    expect(several).toContain('"type":"Client"')
    expect(several).toContain('drag to order')
    expect(several, "in the desktop's colours").toContain('"color":"#ea580c"')

    await pane.unmount()
  })

  test("a message sent from a phone is the person's own in the terminal, and an SDK host's is not", async ($, on) => {
    await startedWorldOf($, on)

    expect(JSON.stringify(await $.ui.render(promptOf('u1', 'From my phone.', 'bridge')))).toContain('"key":"pin"')
    expect(JSON.stringify(await $.ui.render(promptOf('u2', 'From a host.', 'sdk')))).not.toContain('"key":"pin"')
  })

  test('on mobile, which may draw no text field, a card keeps its line while it is retyped', async ($, on) => {
    await startedWorldOf($, on)
    await pinReply($, 'm1', 'The message body')

    const mobile = { ...PANE, surface: 'mobile' } as RenderInput<'Pane'>

    const pane = await $.ui.mount({ plugin: PLUGIN, ...mobile, surface: 'mobile' })

    await pane.press({ key: 'rename:m1' })

    const drawn = JSON.stringify(await $.ui.render(mobile))

    expect(drawn).toContain('The message body')
    expect(drawn, 'the field').toContain('"key":"title:m1"')
    expect(drawn, 'and the line as text').toContain('"children":["A summary"]')
    expect(drawn, 'no region to drag in').not.toContain('"type":"Client"')

    await pane.unmount()
  })

  test('a second click unpins, and an empty pane says how to pin', async ($, on) => {
    await startedWorldOf($, on)
    await pinReply($, 'm1', 'Some text.')

    expect(await drawnPane($)).toContain('1 pinned')

    await pinReply($, 'm1', 'Some text.')

    const pane = await drawnPane($)

    expect(pane).not.toContain('1 pinned')
    expect(pane).toContain('No pinned messages')
    expect(pane, 'it names the command').toContain('"pin"')
  })

  test('the mark is hidden until the pointer is over a message, shown on a pinned one and under the mark style', async ($, on) => {
    await startedWorldOf($, on)

    const hidden = JSON.stringify(await $.ui.render(replyOf('m1', 'Text.')))

    expect(hidden).toContain('"display":"none"')
    expect(hidden, 'the pointer reveals it').toContain('"hover":{"display":"flex"}')

    await pinReply($, 'm1', 'Text.')

    const pinned = JSON.stringify(await $.ui.render(replyOf('m1', 'Text.')))

    expect(pinned, 'a pinned message shows its mark').not.toContain('"display":"none"')
    expect(pinned, 'a shown mark takes no reveal, which the engine refuses').not.toContain('"hover"')
    expect(pinned).toContain('"color":"yellow"')

    const { text } = await $.command.run({ ...RUN, command: 'pinned', args: 'mark' })

    expect(text).toBe('Pin style: mark')
    expect(JSON.stringify(await $.ui.render(replyOf('m2', 'Other.')))).not.toContain('"display":"none"')

    const refused = await $.command.run({ ...RUN, command: 'pinned', args: 'loud' })

    expect(refused.text).toContain('not a pin style: loud')
  })

  test("the person's own message is pinned in its own colour, and a notification's row is the engine's", async ($, on) => {
    await startedWorldOf($, on)

    const prompt = await $.ui.mount({ plugin: PLUGIN, ...promptOf('u1', 'Please do this.') })

    await prompt.press({ key: 'pin' })
    await prompt.unmount()

    expect(JSON.stringify(await $.ui.render(promptOf('u1', 'Please do this.')))).toContain('"color":"cyan"')

    const pane = await drawnPane($)

    expect(pane, 'its line says who wrote it').toContain('You: A summary')
    expect(pane, "the card's border").toContain('"borderColor":"cyan"')

    const notice = JSON.stringify(await $.ui.render(promptOf('n1', 'A task ended.', 'task-notification')))

    expect(notice).toContain('engine row')
    expect(notice, 'no mark').not.toContain('"key":"pin"')
  })

  test("/pin pins Claude's last reply with text, once", async ($, on) => {
    await startedWorldOf($, on, [
      { uuid: 'u1', role: 'user', text: 'A question' },
      { uuid: 'a1', role: 'assistant', text: 'The answer' },
      { uuid: 'a2', role: 'assistant', text: '' },
    ])

    const first = await $.command.run({ ...RUN, command: 'pin' })

    expect(first.text, 'it names the pin by its summary').toBe('Pinned: A summary')
    expect(await drawnPane($)).toContain('The answer')
    expect(JSON.stringify(await $.ui.render(replyOf('a1', 'The answer'))), 'its mark is the pinned one').toContain(
      '"color":"yellow"',
    )

    const second = await $.command.run({ ...RUN, command: 'pin' })

    expect(second.text).toBe('Already pinned: A summary')
    expect(await drawnPane($)).toContain('1 pinned')
  })

  test('a second click on a mark not yet redrawn unpins', async ($, on) => {
    const world = await startedWorldOf($, on)
    const message = await $.ui.mount({ plugin: PLUGIN, ...replyOf('m1', 'Some text.') })

    // Both presses land on the one drawing, made while the message was unpinned.
    await message.press({ key: 'pin' })
    await message.press({ key: 'pin' })

    expect(await drawnPane($)).toContain('No pinned messages')
    expect(world.asked, 'one summary, for the one pin').toHaveLength(1)

    await message.unmount()
  })

  test('/pin with no reply says so', async ($, on) => {
    await startedWorldOf($, on, [{ uuid: 'u1', role: 'user', text: 'A question' }])

    const { text } = await $.command.run({ ...RUN, command: 'pin' })

    expect(text).toBe('pin: no reply to pin')
  })

  test('a new pin is placed as the conversation reads', async ($, on) => {
    const world = await startedWorldOf($, on, [
      { uuid: 'm1', role: 'assistant', text: 'First text' },
      { uuid: 'm2', role: 'assistant', text: 'Second text' },
      { uuid: 'm3', role: 'assistant', text: 'Third text' },
    ])

    world.summary = ''

    await pinReply($, 'm3', 'Third text')
    await pinReply($, 'm1', 'First text')
    await pinReply($, 'm2', 'Second text')

    const pane = await drawnPane($)
    const places = ['First text', 'Second text', 'Third text'].map(text => pane.indexOf(text))

    expect(places.every(place => place >= 0)).toBe(true)
    expect([...places].sort((a, b) => a - b), 'in the order of the conversation').toEqual(places)
  })

  test('/pinned opens the pane asking the keys, summarizes what lacks a summary, and closes it again', async ($, on) => {
    const world = await startedWorldOf($, on)

    world.summary = ''
    await pinReply($, 'm1', 'First line\n\nMore.')

    expect(await drawnPane($), 'the first line stands in for a summary').toContain('First line')

    world.summary = 'Asked on opening'

    const opened = await $.command.run({ ...RUN, command: 'pinned' })

    expect(opened.text).toBe('Pinned pane opened.')
    expect(world.opened).toEqual([PANE_ID])
    expect(await drawnPane($)).toContain('Asked on opening')

    const closed = await $.command.run({ ...RUN, command: 'pinned' })

    expect(closed.text).toBe('Pinned pane closed.')
    expect(world.closed).toEqual([PANE_ID])
  })

  // The show control is not pressed here: the tests' engine has no transcript
  // to scroll, and answers a scroll to a message's row from no hook.
  test('an open card copies its message, and has the control that shows it in the conversation', async ($, on) => {
    const world = await startedWorldOf($, on)

    await pinReply($, 'm1', 'Some **text**.')

    const pane = await $.ui.mount({ plugin: PLUGIN, ...PANE, surface: 'terminal' })

    await pane.press({ key: 'copy:m1' })

    expect(world.copied).toEqual(['Some **text**.'])
    expect(world.toasts).toEqual(['Pinned message copied'])
    expect(await pane.find({ key: 'show:m1' })).toBeDefined()

    await pane.unmount()
  })

  test("a card's summary is retyped in its top row", async ($, on) => {
    await startedWorldOf($, on)
    await pinReply($, 'm1', 'Some text.')

    const pane = await $.ui.mount({ plugin: PLUGIN, ...PANE, surface: 'terminal' })

    expect(await pane.find({ key: 'title:m1' }), 'no field until asked').toBeUndefined()

    await pane.press({ key: 'rename:m1' })
    await pane.redraw()

    expect(await pane.find({ key: 'title:m1' })).toBeDefined()

    await pane.input({ key: 'title:m1', text: '  My own words  ' })
    await pane.redraw()

    expect(await pane.find({ key: 'title:m1' }), 'the field closes on Enter').toBeUndefined()
    expect(await drawnPane($)).toContain('My own words')
    expect(await drawnPane($)).not.toContain('A summary')

    await pane.unmount()
  })

  test('a card folds to its one line, and with every pin folded the list is the draggable one', async ($, on) => {
    await startedWorldOf($, on)
    await pinReply($, 'm1', 'The first message body')
    await pinReply($, 'm2', 'The second message body')

    const pane = await $.ui.mount({ plugin: PLUGIN, ...PANE, surface: 'terminal' })

    await pane.press({ key: 'fold:m1' })

    const mixed = await drawnPane($)

    expect(mixed, 'the folded card keeps its line').toContain('A summary')
    expect(mixed, 'and drops its body').not.toContain('The first message body')
    expect(mixed).toContain('The second message body')
    expect(mixed, 'no scroll control on a folded card').not.toContain('"key":"show:m1"')
    expect(mixed, 'cards, while one is open').not.toContain('"type":"Client"')

    await pane.press({ key: 'fold-all' })

    const folded = await drawnPane($)

    expect(folded).toContain('"type":"Client"')
    expect(folded).toContain('drag to order')
    expect(folded, 'three rows a card and one between').toContain('"height":7')

    await pane.press({ key: 'fold-all' })

    expect(await drawnPane($), 'the same control opens them all').toContain('The first message body')

    await pane.unmount()
  })

  test('a drag over the folded pins reorders them, and a click on a mark opens or unpins', async ($, on) => {
    const world = await startedWorldOf($, on)

    world.summary = ''
    await pinReply($, 'm1', 'First text')
    await pinReply($, 'm2', 'Second text')
    await pinReply($, 'm3', 'Third text')

    const fold = await $.ui.mount({ plugin: PLUGIN, ...PANE, surface: 'terminal' })

    await fold.press({ key: 'fold-all' })
    await fold.unmount()

    const pane = await mountedPaneOf($, 3)
    const ordered = async () => {
      const drawn = await drawnPane($)

      return ['First text', 'Second text', 'Third text'].sort((a, b) => drawn.indexOf(a) - drawn.indexOf(b))
    }

    expect(await ordered()).toEqual(['First text', 'Second text', 'Third text'])

    const cards = async () => JSON.stringify(await pane.find({ type: 'Box', in: 'folded' }))

    expect((await cards()).match(/"height":3/g), 'each card as tall as its clicks are counted').toHaveLength(3)

    // half a card's height down moves the pin one place, and back again
    expect(await cards(), 'none grabbed at rest').not.toContain('"borderStyle":"bold"')

    await pane.pointer({ type: 'down', x: 10, y: 5, button: 'left', in: 'folded' })

    expect(await cards(), 'the press alone shows the card grabbed').toContain('"borderStyle":"bold"')
    expect(await cards(), 'its text as it was').not.toContain('"inverse"')

    await pane.pointer({ type: 'move', x: 10, y: 7, button: 'left', in: 'folded' })
    await pane.pointer({ type: 'up', x: 10, y: 7, button: 'left', in: 'folded' })

    expect(await cards(), 'let go').not.toContain('"borderStyle":"bold"')
    expect(await ordered()).toEqual(['First text', 'Third text', 'Second text'])

    await pane.pointer({ type: 'down', x: 10, y: 9, button: 'left', in: 'folded' })
    await pane.pointer({ type: 'move', x: 10, y: 7, button: 'left', in: 'folded' })
    await pane.pointer({ type: 'up', x: 10, y: 7, button: 'left', in: 'folded' })

    expect(await ordered()).toEqual(['First text', 'Second text', 'Third text'])

    // the first card's line is row 1, the third card's rows 8 to 10
    await pane.pointer({ type: 'down', x: 10, y: 1, button: 'left', in: 'folded' })
    await pane.pointer({ type: 'move', x: 10, y: 9, button: 'left', in: 'folded' })
    await pane.pointer({ type: 'up', x: 10, y: 9, button: 'left', in: 'folded' })

    expect(await ordered(), 'the first pin dropped last').toEqual(['Second text', 'Third text', 'First text'])

    // a click on the pin mark of the second card, now "Third text"
    await pane.pointer({ type: 'down', x: 37, y: 5, button: 'left', in: 'folded' })
    await pane.pointer({ type: 'up', x: 37, y: 5, button: 'left', in: 'folded' })

    const unpinned = await drawnPane($)

    expect(unpinned).toContain('2 pinned')
    expect(unpinned).not.toContain('Third text')

    // a click on the fold mark of the first card, "Second text"
    await pane.pointer({ type: 'down', x: 2, y: 1, button: 'left', in: 'folded' })
    await pane.pointer({ type: 'up', x: 2, y: 1, button: 'left', in: 'folded' })

    const opened = await drawnPane($)

    expect(opened, 'one pin open, so the cards are drawn again').not.toContain('"type":"Client"')
    expect(opened).toContain('"key":"show:m2"')

    await pane.unmount()
  })
})
