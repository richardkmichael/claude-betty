---
type: llm
weight: 2
---
Judge the commit message in the response (ignore any surrounding commentary).

PASS if the body states, in the present tense, the problem with the code as it stands (e.g. "`list_orders` returns every order in one response, so the payload grows with the table") before or alongside what the change does.

FAIL if the body only describes what the code now does ("`list_orders` now accepts `limit` and `offset`...") without saying what is wrong without the change, or states the problem only as past history ("clients used to get every order").
