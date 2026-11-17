# Transcript records

A session transcript is `<projects>/<project key>/<session uuid>.jsonl`: one JSON record per line,
appended in order. A multi-line message is still one line, with its newlines escaped. The record
index that `search` prints and `fetch` takes is the 0-based line number. `<projects>` is
`$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`.

Most records share an envelope: `type`, `uuid`, `parentUuid`, `sessionId`, `timestamp`, `cwd`,
`gitBranch`, `version` (the Claude Code version), `isSidechain`, and `isMeta` on messages Claude
Code inserted rather than the user typed.

## The records worth searching

| `type`         | Holds                                                  | Where the text is                      |
| -------------- | ------------------------------------------------------ | -------------------------------------- |
| `user`         | A typed message, a tool result, or an inserted message | `message.content`: a string, or blocks |
| `assistant`    | Claude's reply: text, thinking and tool calls          | `message.content` blocks               |
| `system`       | Events, named by `subtype`                             | `content`, when present                |
| `attachment`   | Context Claude Code added to a turn, named by its type | `attachment`, with `attachment.type`   |
| `custom-title` | A name set with /rename; the last one is current       | `customTitle`                          |
| `ai-title`     | A generated title                                      | `aiTitle`                              |

Content blocks:

- `user`: `text`, `tool_result` (`tool_use_id`, `content`, `is_error`), `image`. A tool result is a
  `user` record; `toolUseResult` beside `message` carries the tool's structured output.
- `assistant`: `text`, `thinking`, `tool_use` (`id`, `name`, `input`). A tool result answers the
  `tool_use` whose `id` matches its `tool_use_id`. A Skill call is a `tool_use` named `Skill` with
  the skill in `input.skill`.

A `user` record is not always something the user typed. Inserted ones have `isMeta`, a
`isCompactSummary` flag, or text that starts with a tag such as `<task-notification>`,
`<command-name>` or `<local-command-stdout>`. A slash command the user ran is a `user` record whose
text contains `<command-name>/name</command-name>`.

Useful `system` subtypes: `compact_boundary` (everything before it was compacted out of context),
`api_error`, `local_command`, `turn_duration`, `away_summary`. Useful `attachment` types:
`skill_mention` (the user wrote `/name` mid-prompt; a mention, not a run), `queued_command`,
`edited_text_file`, `hook_success` and the other `hook_*` types, `date`.

Everything else is bookkeeping and rarely worth searching: `file-history-snapshot`,
`queue-operation`, `last-prompt`, `mode`, `permission-mode`, `api-request` and its variants,
`summary`, and similar.
