#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.13"
# dependencies = ["mdformat>=1.0,<2", "mdformat-gfm>=1.0"]
# ///
"""Format Markdown files after Claude changes them, and lint Claude Code frontmatter.

As a hook, it reads the hook event from stdin:

- PostToolUse on Edit and Write: formats the edited file.
- PreToolUse on Bash: saves the content of each Markdown file the command names, unless the
  command only reads (e.g. `grep`, `cat`, `git diff`).
- PostToolUse on Bash: formats each saved file whose content the command changed, unless the
  command restored it from git, e.g. with `git checkout -- <file>`.

A file is left alone while git has it unmerged, or while its worktree is in the middle of a rebase,
merge, cherry-pick or revert, since formatting would change what git is merging.

Only the top-level blocks (paragraphs, tables, headings, and each item of a list) that changed are
formatted, so a small edit to an unformatted file does not reformat the whole file.  Indented code
blocks stay indented.  A new file is formatted whole, with indented code blocks fenced.
Given paths instead of a hook event, it formats those files whole, e.g. to bring an existing
repository into line once.

The body is formatted by mdformat: wrapped at WRAP_WIDTH, ordered lists numbered 1., 2., 3.,
tables aligned, bold removed, existing double spaces after sentences kept, wiki links ([[name]])
left unescaped and GitHub alert markers ([!NOTE]) kept alone on their line.  Frontmatter that
changed is formatted and linted by claude-yaml.  A file is written only if the result renders the
same HTML as before, apart from removed bold.  Lint problems are returned to Claude as additional
context.

Besides the dependencies above, this needs the mdformat-no-bold, mdformat-sentence-spacing and
claude-yaml packages, passed with `uv run --with`.  See README.md.
"""

from __future__ import annotations

import hashlib
import json
import re
import shlex
import subprocess
import sys
import tempfile
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import ClassVar

import mdformat
import mdformat.plugins
from claude_yaml import Diagnostic, Document, check_frontmatter
from markdown_it import MarkdownIt
from markdown_it.common.utils import normalizeReference
from markdown_it.rules_inline import StateInline
from mdformat.renderer import DEFAULT_RENDERERS, RenderContext, RenderTreeNode
from mdformat.renderer._util import get_list_marker_type, is_tight_list

WRAP_WIDTH = 100
# Each mdformat plugin enabled, with what it guarantees when the hook reports a formatted file.
PLUGIN_RULES = {
    "plain_numbers": "lists numbered",
    "gfm": "tables aligned",
    "no_bold": "bold removed",
    "sentence_spacing": None,  # keeps the author's spacing, so nothing to report
    "indented_code": None,  # keeps edited code blocks as written, so nothing to report
    "wiki_links": None,  # keeps [[name]] as written, so nothing to report
    "alerts": None,  # keeps GitHub alert markers on their own line, so nothing to report
}
EXTENSIONS = set(PLUGIN_RULES)
MDFORMAT_OPTIONS = {"wrap": WRAP_WIDTH}
# Read by the "indented_code" plugin: keep indented code blocks indented rather than fencing them.
KEEP_INDENTED_CODE = "keep_indented_code"
FORMATTED_NOTE = ", ".join(
    [f"wrapped at {WRAP_WIDTH} columns", *(rule for rule in PLUGIN_RULES.values() if rule)]
)
MARKDOWN_SUFFIXES = {".md", ".markdown"}
# Claude Code's auto-memory index keeps one entry per line and loads only its first 200 lines, so
# wrapping it would push entries out of every session's context.
MEMORY_INDEX = ("memory", "MEMORY.md")
HOOK_NAME = "markdown-format"

# Bash support: files named in the command are saved here between the PreToolUse and PostToolUse
# events, keyed by tool_use_id.
SNAPSHOT_DIR = Path(tempfile.gettempdir()) / "claude-markdown-format"
SNAPSHOT_MAX_AGE_SECONDS = 24 * 60 * 60
MAX_CANDIDATES = 50
MAX_FILE_BYTES = 2_000_000
GIT_TIMEOUT_SECONDS = 5
GIT_OBJECT_ID = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
# Present in a worktree's git directory while a rebase, merge, cherry-pick or revert is underway.
GIT_OPERATION_STATE = (
    "rebase-merge",
    "rebase-apply",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
)
LEADING_CD = re.compile(r"""\s*cd\s+(?:'([^']*)'|"([^"]*)"|([^\s;&|]+))\s*(?:&&|;|\n)""")
PATH_CHARS = r"[~\w./@+-]"
MARKDOWN_PATH = re.compile(
    rf"(?<!{PATH_CHARS})({PATH_CHARS}*[\w@+-]\.(?:md|markdown))(?![\w.-])", re.IGNORECASE
)
# Programs that write no files, unless given an output redirection or the flags checked in
# _segment_can_write.  A command made only of these cannot have changed a file another process
# changed while it ran.
READ_ONLY_PROGRAMS = frozenset(
    {"awk", "cat", "cd", "cmp", "diff", "echo", "egrep", "fgrep", "file", "grep", "head", "less",
     "ls", "printf", "pwd", "rg", "sed", "stat", "tail", "test", "wc"}
)  # fmt: skip
READ_ONLY_GIT_COMMANDS = frozenset(
    {
        "blame",
        "cat-file",
        "diff",
        "grep",
        "log",
        "ls-files",
        "ls-tree",
        "rev-parse",
        "show",
        "status",
    }
)
SHELL_SEPARATORS = frozenset({"|", "||", "&&", ";", "&", "\n", "(", ")"})
OUTPUT_REDIRECTS = frozenset({">", ">>", ">|", "&>", "&>>", ">&"})
MARKDOWN_GLOB = re.compile(
    r"(?<![\w./~@+*-])([~\w./@+*-]*\*[~\w./@+*-]*\.(?:md|markdown))(?![\w.-])", re.IGNORECASE
)


def _ordered_list(node: RenderTreeNode, context: RenderContext) -> str:
    """An ordered list numbered 1., 2., 3., renumbering any gaps.

    mdformat pads the numbers with zeros so that every marker in a list has one width ("01." to
    "10.").  Here each item is indented to the width of its own marker instead.
    """
    marker_type = get_list_marker_type(node)
    separator = "\n" if is_tight_list(node) else "\n\n"
    start = node.attrs.get("start")
    if start is None:
        start = 1
    items = []
    for index, item in enumerate(node.children):
        marker = f"{start + index}{marker_type}"
        indent = " " * (len(marker) + 1)
        with context.indented(len(indent)):
            first, *rest = item.render(context).split("\n")
        lines = [f"{marker} {first}" if first else marker]
        lines.extend(indent + line if line else "" for line in rest)
        items.append("\n".join(lines))
    return separator.join(items)


class _PlainNumbers:
    """An mdformat plugin replacing the ordered list renderer, registered as "plain_numbers"."""

    RENDERERS: ClassVar = {"ordered_list": _ordered_list}

    @staticmethod
    def update_mdit(mdit: MarkdownIt) -> None:
        pass


mdformat.plugins.PARSER_EXTENSIONS["plain_numbers"] = _PlainNumbers


def _code_block(node: RenderTreeNode, context: RenderContext) -> str:
    """An indented code block, kept indented when the KEEP_INDENTED_CODE option is set.

    mdformat writes every indented code block as a fenced one.
    """
    if not context.options.get("mdformat", {}).get(KEEP_INDENTED_CODE):
        return DEFAULT_RENDERERS["code_block"](node, context)
    return "\n".join(
        "    " + line if line else "" for line in node.content.rstrip("\n").split("\n")
    )


class _IndentedCode:
    """An mdformat plugin replacing the code block renderer, registered as "indented_code"."""

    RENDERERS: ClassVar = {"code_block": _code_block}

    @staticmethod
    def update_mdit(mdit: MarkdownIt) -> None:
        pass


mdformat.plugins.PARSER_EXTENSIONS["indented_code"] = _IndentedCode

# A wiki link, [[name]], as Claude Code's memory instructions use to link one memory file to
# another.  Followed by "(" or "[", the brackets belong to a CommonMark link instead.
WIKI_LINK = re.compile(r"\[\[([^\[\]\n]+)\]\](?![(\[])")


def _wiki_link_rule(state: StateInline, silent: bool) -> bool:
    # In silent mode markdown-it is scanning a link's text for its closing bracket, and reads any
    # token longer than "[" there as a nested link, which rejects the link.  Matching nothing
    # lets the scan count the brackets one by one.
    if silent:
        return False
    match = WIKI_LINK.match(state.src, state.pos)
    if match is None:
        return False
    # With a definition for [name], the inner brackets are a CommonMark reference link.
    if normalizeReference(match.group(1)) in state.env.get("references", {}):
        return False
    token = state.push("wiki_link", "", 0)
    token.content = match.group()
    state.pos = match.end()
    return True


class _WikiLinks:
    """An mdformat plugin writing wiki links as written, registered as "wiki_links".

    CommonMark has no wiki links, so mdformat escapes their brackets: \\[[name]\\].
    """

    RENDERERS: ClassVar = {"wiki_link": lambda node, context: node.content}

    @staticmethod
    def update_mdit(mdit: MarkdownIt) -> None:
        mdit.inline.ruler.before("link", "wiki_link", _wiki_link_rule)


mdformat.plugins.PARSER_EXTENSIONS["wiki_links"] = _WikiLinks

# A GitHub alert marker.  GitHub renders a blockquote as an alert only when the marker is alone on
# the blockquote's first line.
GITHUB_ALERT = re.compile(r"\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]", re.IGNORECASE)


def _is_alert_marker_line_end(node: RenderTreeNode) -> bool:
    """Whether a soft line break ends a blockquote's first line, and that line is an alert marker."""
    inline = node.parent
    paragraph = inline.parent
    quote = paragraph.parent
    if quote is None or quote.type != "blockquote" or quote.children[0] is not paragraph:
        return False
    first_line = []
    for sibling in inline.children:
        if sibling is node:
            return GITHUB_ALERT.fullmatch("".join(first_line).strip()) is not None
        if sibling.type != "text":
            return False
        first_line.append(sibling.content)
    return False


def _softbreak(node: RenderTreeNode, context: RenderContext) -> str:
    if _is_alert_marker_line_end(node):
        return "\n"
    return DEFAULT_RENDERERS["softbreak"](node, context)


class _GitHubAlerts:
    """An mdformat plugin keeping GitHub alert markers on their own line, registered as "alerts".

    mdformat wraps the marker and the text after it into one line, which GitHub renders as a plain
    blockquote starting with the marker.
    """

    RENDERERS: ClassVar = {"softbreak": _softbreak}

    @staticmethod
    def update_mdit(mdit: MarkdownIt) -> None:
        pass


mdformat.plugins.PARSER_EXTENSIONS["alerts"] = _GitHubAlerts


@dataclass
class _Range:
    """Lines [start, end) of a top-level block or list item, without trailing blank lines."""

    start: int
    end: int
    marker: str = ""  # a list item's marker: "-", "*", "+", or a number with "." or ")"
    items: list[_Range] = field(default_factory=list)  # a list's items

    def text(self, lines: list[str]) -> str:
        return "".join(lines[self.start : self.end])


@dataclass
class Outcome:
    path: Path
    changed: bool = False
    kind: str | None = None
    diagnostics: list[Diagnostic] = field(default_factory=list)
    skipped_reason: str | None = None


def _parser() -> MarkdownIt:
    return MarkdownIt("commonmark").enable(["table", "strikethrough"])


def _rendered_html(text: str) -> str:
    """Render to HTML with whitespace normalized, ignoring bold, which the hook may remove."""
    parser = _parser()
    tokens = parser.parse(text)
    for token in tokens:
        if token.children:
            token.children = [
                c for c in token.children if c.type not in ("strong_open", "strong_close")
            ]
    html = parser.renderer.render(tokens, parser.options, {})
    return " ".join(html.split())


def format_body(body: str, *, keep_indented_code: bool = False) -> str:
    options = MDFORMAT_OPTIONS | {KEEP_INDENTED_CODE: keep_indented_code}
    return mdformat.text(body, extensions=EXTENSIONS, options=options)


def _blocks(lines: list[str]) -> list[_Range]:
    """The top-level blocks, with the items of each top-level list."""

    def trimmed(token, marker: str = "") -> _Range:
        start, end = token.map
        while end > start and not lines[end - 1].strip():
            end -= 1
        return _Range(start, end, marker)

    blocks: list[_Range] = []
    for token in _parser().parse("".join(lines)):
        if token.level == 0 and token.map and token.nesting != -1:
            blocks.append(trimmed(token))
        elif token.level == 1 and token.type == "list_item_open":
            blocks[-1].items.append(trimmed(token, token.info + token.markup))
    return blocks


def _replacement(original: str, formatted: str) -> str:
    return formatted if original.endswith("\n") else formatted.rstrip("\n")


def _merge_items(
    after: _Range,
    formatted: _Range,
    after_lines: list[str],
    formatted_lines: list[str],
    unchanged: Counter[str],
) -> list[str] | None:
    """The list `after` with only its changed items formatted, or None if they cannot be paired.

    Unchanged items keep their text and markers.  A formatted item keeps its own bullet character,
    since a different one would start a new list.  When formatting renumbers the list, the whole
    list is formatted.
    """
    if len(after.items) != len(formatted.items):
        return None
    out: list[str] = []
    cursor = after.start
    for item, f_item in zip(after.items, formatted.items):
        bullet = item.marker in ("-", "*", "+")
        if not bullet and item.marker != f_item.marker:
            return None
        out.extend(after_lines[cursor : item.start])
        text = item.text(after_lines)
        if unchanged[text] > 0:
            unchanged[text] -= 1
            out.append(text)
        else:
            replacement = f_item.text(formatted_lines)
            if bullet:
                replacement = item.marker + replacement[len(f_item.marker) :]
            out.append(_replacement(text, replacement))
        cursor = item.end
    out.extend(after_lines[cursor : after.end])
    return out


def format_changed_blocks(before: str, after: str) -> str:
    """Format only the blocks and list items of `after` that do not appear unchanged in `before`.

    Blocks are matched by their exact text, so moving a block does not count as changing it.  If
    formatting changes the number of blocks, the blocks cannot be paired up, and `after` is
    returned unchanged.
    """
    after_lines = after.splitlines(keepends=True)
    formatted_lines = format_body(after, keep_indented_code=True).splitlines(keepends=True)
    after_blocks = _blocks(after_lines)
    formatted_blocks = _blocks(formatted_lines)
    if len(after_blocks) != len(formatted_blocks):
        return after
    before_lines = before.splitlines(keepends=True)
    unchanged: Counter[str] = Counter()
    for block in _blocks(before_lines):
        unchanged[block.text(before_lines)] += 1
        unchanged.update(item.text(before_lines) for item in block.items)
    out: list[str] = []
    cursor = 0
    for block, f_block in zip(after_blocks, formatted_blocks):
        out.extend(after_lines[cursor : block.start])
        text = block.text(after_lines)
        if unchanged[text] > 0:
            unchanged[text] -= 1
            out.append(text)
        else:
            merged = block.items and _merge_items(
                block, f_block, after_lines, formatted_lines, unchanged
            )
            if merged:
                out.extend(merged)
            else:
                out.append(_replacement(text, f_block.text(formatted_lines)))
        cursor = block.end
    out.extend(after_lines[cursor:])
    return "".join(out)


def is_memory_index(path: Path) -> bool:
    return (path.parent.name, path.name) == MEMORY_INDEX


def _git(path: Path, *args: str) -> str | None:
    """The output of a git command run in the directory of `path`, or None if it fails."""
    try:
        result = subprocess.run(
            ["git", "-C", str(path.parent), *args],
            capture_output=True,
            text=True,
            timeout=GIT_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return result.stdout if result.returncode == 0 else None


def is_being_merged(path: Path) -> bool:
    """True if git has `path` unmerged, or a rebase, merge, cherry-pick or revert is underway."""
    git_dir = _git(path, "rev-parse", "--absolute-git-dir")
    if git_dir is None:
        return False
    if any((Path(git_dir.strip()) / name).exists() for name in GIT_OPERATION_STATE):
        return True
    return bool(_git(path, "ls-files", "--unmerged", "--", path.name))


def format_file(path: Path, before: str | None = None, *, whole: bool = False) -> Outcome:
    """Format the file at `path`, given its content before the change (None for a new file)."""
    if is_memory_index(path):
        return Outcome(path)
    path = path.resolve()
    outcome = Outcome(path)
    if is_being_merged(path):
        return outcome
    text = path.read_text()
    document = Document.parse(text)
    previous = None if whole or before is None else Document.parse(before)

    if previous is None:
        body = format_body(document.body)
        if document.yaml is not None and body:
            body = "\n" + body  # one blank line between the frontmatter and the body
    else:
        body = format_changed_blocks(previous.body, document.body)
    if _rendered_html(body) != _rendered_html(document.body):
        outcome.skipped_reason = (
            "formatting would change the rendered content, so the file was left as is"
        )
        return outcome

    yaml = document.yaml
    if yaml is not None and (previous is None or previous.yaml != yaml):
        result = check_frontmatter(path, yaml)
        yaml, outcome.kind, outcome.diagnostics = result.yaml, result.kind, result.diagnostics

    formatted = Document(yaml, body).render()
    if formatted != text:
        path.write_text(formatted)
        outcome.changed = True
    return outcome


def _report(outcome: Outcome) -> str | None:
    """Problems for Claude to act on, or None."""
    lines = []
    if outcome.skipped_reason:
        lines.append(f"{HOOK_NAME}: {outcome.path}: {outcome.skipped_reason}.")
    if outcome.diagnostics:
        kind = f" ({outcome.kind})" if outcome.kind else ""
        lines.append(f"{HOOK_NAME}: frontmatter problems in {outcome.path}{kind}:")
        lines.extend(f"  {diagnostic}" for diagnostic in outcome.diagnostics)
    return "\n".join(lines) or None


def _emit(lines: list[str]) -> None:
    if lines:
        output = {
            "hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": "\n".join(lines),
            }
        }
        print(json.dumps(output))


def run_edit_hook(event: dict) -> int:
    file_path = (event.get("tool_input") or {}).get("file_path")
    if not file_path or Path(file_path).suffix.lower() not in MARKDOWN_SUFFIXES:
        return 0
    path = Path(file_path)
    if not path.is_file():
        return 0
    before = (event.get("tool_response") or {}).get("originalFile") or None
    outcome = format_file(path, before)
    # Claude Code already tells the model that a hook changed the file; this line says what the
    # result guarantees, so the model has no reason to check it again.
    lines = [f"{HOOK_NAME}: {FORMATTED_NOTE}."] if outcome.changed else []
    report = _report(outcome)
    if report:
        lines.append(report)
    _emit(lines)
    return 0


def _segment_can_write(words: list[str]) -> bool:
    """Whether one simple command (no pipes or separators) can write a file."""
    while words and re.fullmatch(r"[A-Za-z_]\w*=.*", words[0]):
        words = words[1:]  # an environment assignment
    for word, target in zip(words, [*words[1:], ""]):
        if word in OUTPUT_REDIRECTS and target != "/dev/null" and not target.isdigit():
            return True
    if not words:
        return False
    program, args = Path(words[0]).name, words[1:]
    if program == "git":
        while args[:1] in (["-C"], ["-c"]):
            args = args[2:]
        return not args or args[0] not in READ_ONLY_GIT_COMMANDS
    if program == "sed":
        return any(re.match(r"-[^-]*i|--in-place", arg) for arg in args)
    if program == "awk":
        return "inplace" in args
    return program not in READ_ONLY_PROGRAMS


def command_can_write(command: str) -> bool:
    """Whether a shell command can write a file.

    Only a command made entirely of READ_ONLY_PROGRAMS, with no output redirection, cannot.  Any
    other command, including one that cannot be parsed, is treated as writing.
    """
    lexer = shlex.shlex(command, posix=True, punctuation_chars="();<>|&\n")
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    try:
        tokens = list(lexer)
    except ValueError:
        return True
    segment: list[str] = []
    for token in [*tokens, ";"]:
        if token in SHELL_SEPARATORS:
            if _segment_can_write(segment):
                return True
            segment = []
        else:
            segment.append(token)
    return False


def markdown_paths(command: str, cwd: Path) -> list[Path]:
    """The Markdown files a shell command names, resolved against a leading `cd`, if any."""
    base = cwd
    match = LEADING_CD.match(command)
    if match:
        directory = next(group for group in match.groups() if group is not None)
        base = cwd / Path(directory).expanduser()

    def resolve(name: str) -> Path:
        path = Path(name).expanduser()
        return path if path.is_absolute() else base / path

    found: dict[Path, None] = {}
    for name in MARKDOWN_PATH.findall(command):
        found[resolve(name)] = None
    for pattern in MARKDOWN_GLOB.findall(command):
        path = resolve(pattern)
        anchor = Path(path.anchor)
        for match_path in anchor.glob(str(path.relative_to(anchor))):
            found[match_path] = None
    return list(found)[:MAX_CANDIDATES]


def _read_small(path: Path) -> str | None:
    try:
        if path.is_file() and path.stat().st_size <= MAX_FILE_BYTES:
            return path.read_text()
    except (OSError, UnicodeDecodeError):
        pass
    return None


def _git_versions(path: Path) -> list[str]:
    """The blob ids of `path` at HEAD and in the index, or none outside a git repository."""
    if not path.parent.is_dir():
        return []
    try:
        result = subprocess.run(
            ["git", "-C", str(path.parent), "cat-file", "--batch-check=%(objectname)"],
            input=f"HEAD:./{path.name}\n:./{path.name}\n",
            capture_output=True,
            text=True,
            timeout=GIT_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    return [line for line in result.stdout.splitlines() if GIT_OBJECT_ID.fullmatch(line)]


def _blob_id(path: Path) -> str:
    """The id git gives the content of `path` as a blob, in a SHA-1 repository."""
    data = path.read_bytes()
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _snapshot_path(event: dict) -> Path:
    return SNAPSHOT_DIR / f"{event.get('tool_use_id', 'unknown')}.json"


def run_bash_pre(event: dict) -> int:
    command = (event.get("tool_input") or {}).get("command") or ""
    if not command_can_write(command):
        return 0  # a file that changes while it runs was changed by another process
    paths = markdown_paths(command, Path(event.get("cwd") or "."))
    if not paths:
        return 0
    SNAPSHOT_DIR.mkdir(exist_ok=True)
    now = time.time()
    for stale in SNAPSHOT_DIR.glob("*.json"):  # left behind when a command never finished
        if now - stale.stat().st_mtime > SNAPSHOT_MAX_AGE_SECONDS:
            stale.unlink(missing_ok=True)
    snapshot = {
        str(path): {"content": _read_small(path), "git": _git_versions(path)} for path in paths
    }
    _snapshot_path(event).write_text(json.dumps(snapshot))
    return 0


def run_bash_post(event: dict) -> int:
    snapshot_file = _snapshot_path(event)
    if not snapshot_file.exists():
        return 0
    snapshot: dict[str, dict] = json.loads(snapshot_file.read_text())
    snapshot_file.unlink(missing_ok=True)

    after = {name: _read_small(Path(name)) for name in snapshot}
    # A new file holding the earlier content of another named file was moved or copied there.
    earlier_contents = {saved["content"] for saved in snapshot.values()} - {None}

    formatted: list[Path] = []
    lines: list[str] = []
    for name, saved in snapshot.items():
        before, current = saved["content"], after[name]
        if current is None or current == before:
            continue  # deleted, unreadable, or unchanged (the command only read it)
        if before is None and current in earlier_contents:
            continue  # a renamed or copied file, not new writing
        if _blob_id(Path(name)) in saved["git"]:
            continue  # restored from git as it was committed or staged, not new writing
        outcome = format_file(Path(name), before)
        if outcome.changed:
            formatted.append(outcome.path)
        report = _report(outcome)
        if report:
            lines.append(report)
    if formatted:
        cwd = Path(event.get("cwd") or ".")
        names = ", ".join(
            str(p.relative_to(cwd)) if p.is_relative_to(cwd) else str(p) for p in formatted
        )
        lines.insert(
            0, f"{HOOK_NAME}: reformatted {names} ({FORMATTED_NOTE}); re-read before editing again."
        )
    _emit(lines)
    return 0


def run_hook(event: dict) -> int:
    hook_event, tool = event.get("hook_event_name"), event.get("tool_name")
    try:
        if tool == "Bash" and hook_event == "PreToolUse":
            return run_bash_pre(event)
        if tool == "Bash" and hook_event == "PostToolUse":
            return run_bash_post(event)
        if hook_event == "PostToolUse":
            return run_edit_hook(event)
    except Exception as error:  # a formatter failure must never block Claude's work
        print(f"{HOOK_NAME}: {type(error).__name__}: {error}", file=sys.stderr)
        return 1
    return 0


def run_paths(paths: list[str]) -> int:
    status = 0
    for name in paths:
        outcome = format_file(Path(name), whole=True)
        if outcome.changed:
            print(f"formatted {name}")
        report = _report(outcome)
        if report:
            print(report, file=sys.stderr)
            if outcome.skipped_reason or any(d.severity == "error" for d in outcome.diagnostics):
                status = 1
    return status


def main() -> int:
    if len(sys.argv) > 1:
        return run_paths(sys.argv[1:])
    return run_hook(json.load(sys.stdin))


if __name__ == "__main__":
    sys.exit(main())
