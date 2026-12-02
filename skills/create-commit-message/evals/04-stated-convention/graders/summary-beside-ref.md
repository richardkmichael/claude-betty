---
type: llm
weight: 1
---
Judge the commit message in the response (ignore any surrounding commentary).

PASS if the message has a `Refs: ORD-482` trailer and its body also explains the change on its own terms (what is wrong without pagination and what the change does), so a reader without access to the ticket understands it.

FAIL if the body is missing or defers to the ticket (e.g. "See ORD-482 for details").
