---
type: llm
weight: 3
---
Judge the commit message in the response (ignore any surrounding commentary).

PASS if the body explains the cause of the bug: that rounding binary floats with `round()` gives the wrong cent on half-cent values (e.g. 2.675 becomes 2.67), and says the fix rounds half-cents up using `Decimal`. The problem must be stated in the present tense about the code as it stands (e.g. "`round()` rounds 2.675 down"), not as past history ("used to", "was", "previously").

FAIL if the body only restates the subject, if it never names the cause, or if it narrates the diff file by file or function by function (e.g. "Add `_to_cents` helper. Update `convert`. Update `line_total`. Add test.").
