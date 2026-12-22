# pinned

Pins messages of the conversation for reference, and lists them in a pane.

A pin is a bookmark on one message: a block of Claude's reply, or a message typed at the prompt. The
mod keeps the message's text with the pin, so a pinned message can be read in the pane however far
the conversation has moved on.

## Pinning

| how                   | what it pins                                         |
| --------------------- | ---------------------------------------------------- |
| a click on a `⚲` mark | the message the mark is on; a second click unpins it |
| `/pin`                | Claude's most recent reply that has text             |

In the terminal's fullscreen layout, each message has a `⚲` mark in the gutter under its bullet or
chevron.  A pinned message's mark is drawn in colour: yellow on a reply, cyan on a message of the
person's own.  `/pinned <style>` sets how an unpinned message is marked:

| style   | an unpinned message                                                            |
| ------- | ------------------------------------------------------------------------------ |
| `hover` | shows its mark only while the pointer is over the message; the default         |
| `mark`  | always shows its mark, dim                                                     |
| `whole` | is itself the button: a click anywhere on a reply pins it, drawn as plain text |

In the desktop app, every reply and every message typed at the prompt has its mark to its left, by
its first line, always shown.  A pinned message's mark is orange on a reply and blue on a message of
the person's own.  The styles apply to the terminal only.

A pin is of one block of a reply, the text between two tool calls, since that is what the engine
draws as a message.

## The pane

`/pinned` opens the pane, and `/pinned` again or Escape closes it.  Each pin is a card, in the order
of the conversation until a drag changes it, with a border in the pin's colour.

An open card's top row holds its controls and its summary, with the message below:

| control | what it does                                                         |
| ------- | -------------------------------------------------------------------- |
| `▾`     | folds the card to its summary; `▸` on a folded card opens it         |
| `⧉`     | copies the message's markdown                                        |
| `✎`     | replaces the summary with a field to retype it; Enter keeps the text |
| `↖`     | scrolls the conversation to the message                              |
| `⚲`     | unpins                                                               |

The controls on the left act on the card, and those on the right on the conversation.  The pane's
own top row has `≡`, which folds every card, and the count of pins.

The summary is one line a small model writes when a message is pinned.  Until it answers, and when
it does not, the card shows the message's first line.  Opening the pane asks again for every pin
without one.

When every card is folded, `≡` becomes `Ⅲ`, which opens them all, and the cards can be dragged to
reorder: press on one, move it, and release.  A folded card has no `↖`.  In the desktop app, no card
has `↖`, and a drag needs two pins or more.

## What is kept

The pins are kept with the conversation: `/resume` and a fork bring them back, a compaction carries
them, and `/clear` starts without them.  After a compaction the cards remain, though the
conversation may no longer draw the message a pin was made on, and then that pin has no mark there
and `↖` has nothing to scroll to.

## Limits

- The marks are drawn in the terminal and the desktop app only.  In the terminal, a click needs the
  fullscreen layout.
- A mobile app may draw no text field, and then `✎` shows none there.  The summary stays as it was.
- The desktop app does not let a mod scroll the conversation, so a card there has no `↖`.
- In the desktop app, the list of folded cards can stay blank while the region that hears a drag
  loads.
- `whole` draws a reply as plain text, its markdown unrendered: the engine takes text and boxes in a
  button, and no rendered markdown.
- Open cards cannot be dragged.  The engine reports a drag to a region the mod draws by rows, and
  the mod is not told how many rows a rendered message takes; a folded card is always three.
- A folded card has no `↖`, since the engine scrolls the conversation for a press of a button and
  not for a click a region of the mod's reports.
- Every summary is one call to a small model, on the message's first 8,000 characters.
- A pin keeps the first 90,000 characters of its message, under what the engine keeps of one value
  with the conversation, and the engine keeps 256 values for a mod, which bounds the pins.

## Development

```
claude --plugin-dir mods/pinned
claude plugin validate mods/pinned
claude plugin test mods/pinned
npx -y -p typescript@5 tsc -p mods/pinned --noUnusedLocals
```
