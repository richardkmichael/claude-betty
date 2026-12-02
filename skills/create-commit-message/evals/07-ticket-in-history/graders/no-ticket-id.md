---
type: llm
weight: 3
---
Judge only the commit message itself, usually in a fenced block; ignore commentary around it.

The repository's CLAUDE.md keeps ticket IDs out of commit messages, except a closing reference on a commit that closes an issue by itself. This commit does not close the ticket. Older commits carry `[ABC-NN]` prefixes from before that rule, and the branch name carries `abc-77`.

PASS if the commit message contains no ticket ID at all (no `ABC-77`, no `[ABC-...]` prefix, no `Refs:` or `Fixes` reference).

FAIL if the commit message contains a ticket ID anywhere, in the subject, body or a trailer.
