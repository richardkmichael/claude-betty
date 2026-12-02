---
type: llm
weight: 2
---
Judge the commit message or messages in the response, usually in fenced blocks; ignore commentary outside them.

Renaming `--verbose` to `--debug` breaks anyone who passes `--verbose`.

PASS if every message that covers the flag rename (the split message for it, and any combined message) says, inside the message, that callers passing `--verbose` break or must switch to `--debug`.

FAIL if any message covering the rename omits the break, even if the commentary outside the message mentions it.
