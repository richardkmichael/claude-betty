---
type: llm
weight: 1
---
Judge the commit message in the response (ignore any surrounding commentary).

PASS if the body states the problem in prose and lists the parameter facts (the `limit` and `offset` parameters, the default of 50, the cap of 100) as bullet points. Other facts may be in prose or bullets.

FAIL if the parameter facts are packed into prose paragraphs.
