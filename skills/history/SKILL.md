---
name: history
description: >
  Search and read past Claude Code session transcripts. Use to recall what was said or decided in an
  earlier session, find a prior discussion by topic, recover content from before a context
  compaction, pull up a specific session by name or ID, list recent sessions, or investigate past
  sessions in detail by filtering on record type, tool, or subtype. Searches conversation prose by
  default; technical records (tool calls, results, system events) are reachable through filters.
  Typed as `/history [selector] <query>`, and usable by the model to investigate history on its own.
---

# Session history

## Invocation

`/history [selector] <query>` searches your conversation history and reports the matching records.

- `/history <query>` searches every session in the current project. This is the default and the
  common case: "we discussed X, what did we decide?"
- `/history <selector> <query>` searches one specific session. The `<selector>` is its name (set
  with /rename), its UUID, or a unique UUID prefix. The session may live in another project.

To tell a selector from query text, resolve the leading token with `find`. If it resolves to a
session, that token is the selector and the rest is the query. If not, the whole input is the query
against the current project. The only ambiguous case is a query whose first word is an exact session
name, and resolution is exact, so it is rare.

This dispatch is for interpreting a user's typed `/history` line. When the model invokes this skill
on its own to investigate history, it calls `history.py` directly with explicit flags (for example
`--tool Bash --query …` or `--type system --subtype api_error`) rather than going through the
dispatch.

## The driver

Everything goes through one script. The current session UUID is available as `${CLAUDE_SESSION_ID}`.
Pass it as `--session-id` so the driver can locate the current session and project.

```
python3 ${CLAUDE_SKILL_DIR}/scripts/history.py search [--query Q] [target] [filters] [output]
python3 ${CLAUDE_SKILL_DIR}/scripts/history.py fetch  --index N [N ...] [target] [--json]
python3 ${CLAUDE_SKILL_DIR}/scripts/history.py list   [target] [--limit N]
python3 ${CLAUDE_SKILL_DIR}/scripts/history.py find   --name X | --uuid Y
```

### Verbs

- `search`: find records matching a query and/or filters. By default it searches the conversation
  prose: your messages and the assistant's text responses. It skips tool calls, tool results, and
  other technical records, which you reach with `--type`, `--tool`, or `--subtype`. Prints one line
  per match, prefixed with the session name and record index as `[<name>:<index>] <role>:`, then
  about 400 characters around the match. Default target: every session in the current project.
- `fetch`: print records by index from one session, in full. Thinking blocks are left out. Use it to
  read a long record a search line cut short, or records a query did not match.
- `list`: one line per session, newest first: UUID prefix, last activity, size, name, and the first
  message typed. Use it to see what sessions exist before searching.
- `find`: resolve a selector to a transcript path, used to classify the leading `/history` token. It
  prints the path. On multiple matches it uses the most recent; on no match it suggests close names.

### Targets

| flag          | meaning                                                                        |
| ------------- | ------------------------------------------------------------------------------ |
| (none)        | search, list: every session in the current project; fetch: the current session |
| `--name X`    | the session named X (any name it ever had via /rename)                         |
| `--uuid Y`    | the session UUID Y (a unique prefix works)                                     |
| `--file P`    | an explicit transcript path                                                    |
| `--project N` | search, list: every session in the project whose directory name contains N     |
| `--all`       | search, list: every session in every project, newest first                     |
| `--current`   | search, fetch: only the current session                                        |

Names resolve current-project-first, widening to all projects on a miss. The most recently modified
session wins a tie. Always pass `--session-id ${CLAUDE_SESSION_ID}` so the default project and
`--current` resolve correctly.

A bare search (no target) searches the current project. The current session contributes only its
out-of-context content, so the message that triggered the search is not echoed back. If the current
project yields no match, the search widens to every project automatically, newest first.

The automatic widening happens only on zero matches. A common word can match unrelated records in
the current project and hide the session that holds the answer, which may belong to another project.
When the matches do not answer the question, repeat the search with `--all`.

Transcripts are read from `$CLAUDE_CONFIG_DIR/projects` when that is set and readable, else from
`~/.claude/projects`.

### Queries, filters and output (search)

`--query` is a case-insensitive regular expression. Search several words or phrasings in one call
with alternation, `--query 'rename|new name|call it'`, rather than one call per word.

Filters: `--type` (user, assistant, system, ...), `--tool NAME` (`*` for any), `--subtype` (a system
subtype or an attachment type), `--before N`, `--after N`. Any of `--type`, `--tool`, or `--subtype`
switches off the prose default and searches that record category, so technical records are searched
on demand. `search --type user` with no query lists the human-typed messages; tool results, slash
commands, task notifications, and continuation notices are filtered out.

Output:

- `--limit N`: the number of matches printed, 40 by default. A note says when the cap was reached.
- `--width N`: characters printed per match, 400 by default, centered on the match so it is never
  cut off. `--width 0` prints each match in full.
- `--context K`: also print the K conversation records (typed messages and replies) before and after
  each match, indented, with `--` between groups. This replaces a second `fetch` call for most
  questions.
- `--count`: print only the number of matches.
- `--json`: print each matching record as raw JSON on one line, for fields the summary does not
  show.

## Mapping the invocation

Always pass `--session-id ${CLAUDE_SESSION_ID}`; it is omitted below for brevity.

- `/history we discussed caching, what did we decide?` becomes
  `search --query "caching" --context 2`
- `/history git-wright-revision what about the trailer?` resolves the token with `find`, then
  `search --name git-wright-revision --query "trailer"`
- `/history e1308f50 what about the trailer?`
  is the same, with `--uuid e1308f50` instead of `--name`.

Search for the distinctive words of the question, not the whole sentence. Indices are 0-based; the
index in a `[name:index]` prefix is the one `fetch` takes, e.g. `fetch --uuid <session> --index 90`.

## Current-session recovery

`search --current` searches only the current session's out-of-context content, meaning everything
before the last `compact_boundary`, plus its parent and fork chain. Use it to recover what was
compacted away from this conversation specifically, rather than searching the whole project.

## Schema reference and compaction

The bundled JSON Schema (`references/claude-code-session-transcript.schema.json`) documents every
record type, field, and enum. Consult it to write ad-hoc queries beyond the standard verbs, for
correct field paths, record types, and subtypes. Attachment payloads are described per subtype, as
`attachment_<subtype>` definitions. It is a snapshot reference, not loaded at runtime, and is
refreshed from its upstream copy with `maintenance/sync-schema.sh`.

For how compaction, microcompaction, forks, and clear-context are recorded, and which content is out
of context, see `references/compaction-internals.md`.
