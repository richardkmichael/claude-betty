---
max_turns: 15
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill, Bash]
plugins: ["../.."]
tags: [new-commit]
---

The fix for the timeout bug is staged: a `90s` timeout was waiting 90 minutes. It broke when we added unit suffixes to duration parsing, which is already on main. Draft the commit message; I'll commit it.
