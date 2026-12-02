---
type: llm
weight: 1
---
Judge only the commit message itself, usually in a fenced block; ignore commentary around it.

The bug has been present since the functions were written, so it is not a regression.

PASS if the commit message cites no commit hash. FAIL if the commit message cites one (e.g. "introduced in 9e7f3bd", "Fixes: d419406"). Hashes mentioned only in the commentary outside the message do not count.
