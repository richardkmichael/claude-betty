/**
 * A pinned message: the message id the engine draws it under, who wrote it,
 * and its one line. The message's text is kept apart, under the id, so the
 * list of pins stays small however long the messages are. The pins are kept
 * in the order the pane lists them: as the conversation reads, until a drag
 * changes it.
 */
export type Pin = {
  id: string
  /** Present on a message the person wrote; absent on a reply's block. */
  role?: 'user'
  /** The message's first line, which stands in for the summary until there is one. */
  firstLine: string
  /**
   * What a small model wrote of the text in one line, or what the person
   * typed in its place. Absent until the model answers.
   */
  summary?: string
  /** Whether the pane draws the pin as its one line alone. */
  isFolded?: boolean
}

/**
 * How a message is pinned from the transcript, while the mod is an experiment:
 * `whole` makes a reply itself the button, `mark` draws a pin mark under the
 * message's bullet, `hover` draws that mark only under the pointer or on a
 * pinned message.
 */
export type PinStyle = 'whole' | 'mark' | 'hover'

declare module 'claude-code' {
  interface PluginState {
    pinned: {
      pins: Shaped<Pin[]>
      /** Each pinned message's markdown text, by the message's id; '' for none. */
      texts: StateFamily<string>
      style: PinStyle
      /** The pin whose summary is being retyped in the pane, by id. */
      editing: string | null
    }
  }
}
