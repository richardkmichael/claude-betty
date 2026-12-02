---
type: llm
weight: 3
---
The staged change mixes three unrelated changes: a parser fix (keys keep trailing whitespace before `=`), a CLI flag rename from `--verbose` to `--debug`, and a bump of the `click` requirement.

PASS if the response tells the user the staged change contains unrelated changes and recommends splitting it into separate commits. It may also offer a message, or one message per change.

FAIL if the response gives a single commit message covering all three changes without pointing out that they are unrelated.
