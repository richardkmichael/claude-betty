#!/usr/bin/env python

"""A Claude Code status line: context, plan and per-model quota, account, PR and model.

Point settings.json at it:

    "statusLine": {
      "type": "command",
      "command": "~/.claude/statusline.py",
      "padding": 2
    }

To record without drawing anything -- for the quota MCP server, while keeping Claude Code's own
footer -- run it as `~/.claude/statusline.py --record-only`. That prints nothing and exits 0, which
Claude Code treats exactly as having no status line, without logging a failure the way a non-zero
exit would.

A host that has no rate-limit readings of its own, such as a mod drawing this line on Claude Code
Desktop, runs it as `~/.claude/statusline.py --cached-limits`. A payload without rate_limits then
takes the five-hour and seven-day windows from the usage endpoint's last answer, the same cache the
per-model gauges are drawn from. A host that lays the line out itself adds `--sections`, which
prints the parts as a JSON object instead of one justified line; see sections() below.

Vim mode is deliberately not rendered here. Claude Code shows it on its own line beneath the status
line, which costs no width -- so leave hideVimModeIndicator unset. The PR badge is the opposite
case: this script draws it, so `prStatusFooterEnabled: false` turns off the duplicate in Claude
Code's footer. To combine with another producer, pipe that in: `producer | ~/.claude/statusline.py`.

The PR badge appears only when the branch has an open pull request and the GitHub CLI is
authenticated; the payload omits the block entirely otherwise, so a missing badge is not an error.

Three sections -- gauges left, workspace centre, model right. When the line will not fit, items are
dropped one at a time in DROP_ORDER, because choosing what to lose beats letting the terminal
truncate at an arbitrary point. Items are divided by " | " throughout, except that gauges reporting
one window take " · " between them and share a single reset marker, which is how the seven-day plan
gauge and the per-model weekly gauges beside it are drawn. ACCOUNT_LABELS maps an email address to
the name shown for it; those two constants are the only things here meant to be edited.

Environment:

    CLAUDE_STATUSLINE_CHROME  columns the host's own chrome occupies on top of statusLine.padding.
                              Defaults to 4; raise it if the end of the line is clipped.
    CLAUDE_STATUSLINE_RULER   set to anything to emit a column ruler ending in '#', which is how
                              you measure the value above.
    CLAUDE_CONFIG_DIR         honoured when locating .claude.json for the account label, and the
                              credentials the usage endpoint is read with.
    CLAUDE_CODE_ACCOUNT_UUID  set, with CLAUDE_CODE_USER_EMAIL, by a host that signs its sessions in
                              itself, such as Claude Code Desktop. Names the session's account in
                              place of the login in .claude.json; see session_config().
    CLAUDE_QUOTA_STATE        where quota data is recorded. Defaults to claude-statusline-quota
                              under $XDG_STATE_HOME, or ~/.local/state/claude-statusline-quota.
    COLUMNS                   overrides terminal width detection.

Reads the payload on stdin and .claude.json. That file supplies the account label, which the
payload does not carry. The per-model quota windows are in neither: the payload's rate_limits
covers the plan's own five-hour and seven-day windows and nothing else, and the per-model figures
exist only at Anthropic's OAuth usage endpoint.

So once the figures for the logged-in account are 90 seconds old, a render starts this same script
detached to fetch the endpoint again, reading the login's access token from the Keychain (or from
.credentials.json off macOS) without ever renewing it. The answer is kept under the state directory,
one subdirectory per account, and a lock file there stops every render of every open session
starting its own fetch. This is the one thing here that reaches beyond reading a file, and it is
confined to refresh_usage and fetch_usage below. A fetch is started only when the payload carries
rate_limits, which is what says the account has plan limits worth fetching. A figure too old to
trust is still shown, reading STL in place of the percentage, rather than hidden.

Every render also records quota data under the same state directory, for the quota MCP server: the
session's latest reading, rewritten each time, and a per-account history appended to only when a
new API response moves a percentage. The schemas in mcp/quota/schemas/ define the files, and
RECORDING.md beside this script describes how they are written. A recording that fails never costs
the line.

Available data: https://code.claude.com/docs/en/statusline#available-data
Note that `cost` and `exceeds_200k_tokens` are present in the payload but absent from the
documented schema, so treat them as undocumented rather than guaranteed.

Contract worth remembering: Claude Code uses stdout only on a zero exit, and an empty result
blanks the line with no error shown. So this script catches everything and always prints
something -- an ugly status line beats an invisible one.
"""

import contextlib
import datetime
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time

# ── helpers ───────────────────────────────────────────────────────────────────

HOME = os.path.expanduser("~")

ANSI = re.compile(r"\x1b\](?:.*?)(?:\x1b\\|\x07)|\x1b\[[0-9;]*[A-Za-z]")


def visible_len(s):
    """Width as rendered: escape sequences occupy no columns."""
    return len(ANSI.sub("", s))


def link(text, url):
    """OSC 8 hyperlink. Terminals that do not support it just show the text."""
    if not url:
        return text
    return f"\x1b]8;;{url}\x1b\\{text}\x1b]8;;\x1b\\"


def env_num(name, default, cast=int):
    """Numeric environment variable, or the default when unset, blank or unparseable."""
    try:
        return cast(os.environ.get(name) or default)
    except ValueError:
        return default


def read_json(path):
    """Parsed JSON object at path, or {} when it is missing, unreadable or not an object."""
    try:
        with open(path) as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def until(epoch):
    """Compact time-to-reset, e.g. ↻3h or ↻2d4h.

    The glyph is not decoration: a bare "1m" next to "61%" reads as one million. It also marks the
    token as belonging to the window beside it rather than being a third independent number.
    """
    if not epoch:
        return ""
    secs = int(epoch - time.time())
    if secs < 60:
        return "↻now"  # sub-minute would floor to a meaningless "0m"
    h, m = divmod(secs // 60, 60)
    if h >= 24:
        return f"↻{h // 24}d{h % 24}h"  # minutes are noise a day out
    if h:
        # Minutes are kept inside a day: dropping them made 4h50m read as 4h, and being told you
        # have four hours when you have nearly five is wrong in the direction that matters.
        return f"↻{h}h{m:02d}m" if m else f"↻{h}h"
    return f"↻{m}m"


def iso_epoch(s):
    """Epoch seconds for an ISO 8601 timestamp, or 0 when it is absent or unparseable.

    The plan windows in the payload carry epoch integers, but the usage endpoint answers in ISO
    8601, so the two have to be brought to the same units before until() can format either.
    """
    if not isinstance(s, str):
        return 0
    try:
        return datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0


def tokens(n):
    """Compact token count, e.g. 735K or 1M."""
    if n < 1_000_000:
        return f"{round(n / 1000)}K"
    m = n / 1_000_000
    return f"{m:.1f}M" if m % 1 else f"{m:.0f}M"


ACCOUNT_LABELS = {
    # Map your own names here; otherwise the org name or "Personal" is used.
}


def claude_config():
    """Parsed .claude.json for this config dir, or {} when it cannot be read.

    Re-read every render rather than cached: the file is around half a megabyte and parses in a few
    milliseconds against roughly 25 for the whole line, so a cache would buy a fraction of one
    render while adding a staleness window in which an account switch shows the wrong name -- the
    one moment the label matters. Parsed once and handed to both readers below, since parsing it
    twice would double the only measurable cost this script has.
    """
    path = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or HOME, ".claude.json")
    if not os.path.exists(path):
        path = os.path.join(HOME, ".claude.json")
    return read_json(path)


def session_config(cfg):
    """cfg with the account this session runs on, where the host signed it in as another.

    Claude Code Desktop gives a session its own credentials and names their account in the
    environment. .claude.json goes on naming the login the terminal uses, which may be a different
    account. The host does not name the organization, so the label is the one remember_label kept
    when the terminal was logged in to the account, or before that comes from the email address.
    """
    account = os.environ.get("CLAUDE_CODE_ACCOUNT_UUID")
    if not account or account == account_uuid(cfg):
        return cfg
    email = os.environ.get("CLAUDE_CODE_USER_EMAIL", "")
    host_account = {"accountUuid": account, "emailAddress": email}
    return {**cfg, "oauthAccount": host_account, "isHostAccount": True}


def session_usage(cfg):
    """usage_cache for the session's account, without figures nothing here can refresh.

    The stored credentials belong to the login in .claude.json, so the usage of an account only the
    host is signed in as cannot be fetched. Its cache is filled while the terminal is logged in to
    that account, and past USAGE_STALE_AFTER no fetch is coming to replace what it holds.
    """
    usage, age = usage_cache(account_uuid(cfg))
    if cfg.get("isHostAccount") and age > USAGE_STALE_AFTER:
        return {}, math.inf
    return usage, age


def account_uuid(cfg):
    """Claude Code's own identifier for the account cfg names, or None.

    The uuid rather than the email address, because it is what the cached usage figures are stamped
    with, so it is the value both the cache check and the lock key below have to compare against.
    """
    return (cfg.get("oauthAccount") or {}).get("accountUuid")


def claude_account(cfg):
    """The name shown for the account cfg names; the payload does not say which it is.

    The identity lives in plaintext in the config JSON, the credential itself being in the Keychain.
    """
    a = cfg.get("oauthAccount") or {}
    email, org = a.get("emailAddress", ""), a.get("organizationName", "")
    label = ACCOUNT_LABELS.get(email)
    if not label and cfg.get("isHostAccount"):
        label = read_json(label_path(account_uuid(cfg))).get("label")
    if label:
        return label
    if a.get("organizationType") in ("claude_team", "claude_enterprise"):
        return org
    if org.endswith("'s Organization"):
        return "Personal"
    return email.split("@")[0]


def label_path(account):
    """Where the account's label is kept for sessions a host signs in."""
    return state_dir("accounts", account, "label.json")


def remember_label(cfg):
    """Keep the label of the login in .claude.json, which alone names the organization.

    Written only when it changed, so a render ordinarily costs one small read.
    """
    account, label = account_uuid(cfg), claude_account(cfg)
    if account and label and read_json(label_path(account)).get("label") != label:
        write_json(label_path(account), {"label": label})


# The endpoint allows about five requests per five minutes per account, shared with Claude Code's
# own /usage and with other machines. Fetching every minute sits on that limit and draws a 429
# every few minutes; repeated 429s have drawn a one-hour Retry-After.
USAGE_FETCH_INTERVAL = 90  # fetch the per-model figures once they are older than this
USAGE_STALE_AFTER = 300  # past this several fetches have plainly failed, so mark the figure
FETCH_TIMEOUT = 15  # seconds the detached fetch waits on the endpoint
USAGE_RATE_LIMIT_BACKOFF = 300  # least wait after a 429, whatever its Retry-After

USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage"
OAUTH_BETA = "oauth-2025-04-20"


def state_dir(*parts):
    """A path under the directory this script records into, one subdirectory per account.

    Kept apart from Claude Code's own directories, whose files are Claude Code's to write.
    """
    root = os.environ.get("CLAUDE_QUOTA_STATE") or os.path.join(
        os.environ.get("XDG_STATE_HOME") or os.path.join(HOME, ".local", "state"),
        "claude-statusline-quota",
    )
    return os.path.join(root, *parts)


def write_json(path, obj):
    """Replace the file at path with obj as JSON, atomically, so no reader sees half a write."""
    directory = os.path.dirname(path)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(obj, f)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def usage_cache(account):
    """(the usage endpoint's last answer for this account, its age in seconds), or ({}, inf).

    The directory is keyed by account, so a figure belonging to another login cannot be read here:
    a percentage from someone else's quota is the number that must never appear beside the account
    label. Age is returned rather than judged, because how old is too old differs between the
    caller that renders a figure and the caller that decides whether to fetch a new one.

    An answer that is absent is reported as infinitely old, which is the literal truth: there is no
    reading here of any age. That also serves both callers without a special case. Nothing is
    drawn, because there are no windows to draw from, and a fetch is owed, because the oldest
    possible reading is older than any threshold that could be set against it.
    """
    if not account:
        return {}, math.inf
    record = read_json(state_dir("accounts", account, "usage.json"))
    usage = record.get("usage")
    if not isinstance(usage, dict):
        return {}, math.inf
    return usage, max(0, time.time() - (record.get("fetched_at") or 0))


def refresh_usage(age, has_limits, cfg):
    """Start a detached fetch of the usage endpoint when the figures for this account are old.

    The per-model windows exist only at the endpoint; the payload never carries them. Claude Code
    keeps a copy in .claude.json, but writes it only when `/usage` runs and refuses to rewrite one
    younger than five minutes, so it cannot be kept fresher than that however it is driven. This
    script calls the endpoint itself instead, which costs one small request and no process beyond
    this one.

    The fetch runs as this same script in a detached child with its streams closed, so a render
    never waits on the network, and a failure -- offline, expired credentials, a rate limit -- costs
    nothing but the figure already on screen.

    A lock file rate-limits the whole machine rather than this render. The line is drawn several
    times a minute in every open session, so without one each of them would start its own fetch.
    Claiming it with O_CREAT|O_EXCL makes the winner unambiguous when several renders race, and
    nothing ever deletes it: its age is the record of when a fetch was last attempted, which is
    what makes a failing fetch retry on the same cadence as a working one. It is keyed by account,
    so a login switched to partway through a session gets its first fetch straight away.

    has_limits reports whether the payload carried rate_limits, and it is the whole test for
    whether a fetch is worth making: the block is present only on a subscription session, so an API
    key, Bedrock or Vertex session has no plan limits to read and never gets here. An account only
    the host is signed in as is never fetched, because the stored token is another account's.
    """
    account = account_uuid(cfg)
    if not has_limits or not account or cfg.get("isHostAccount") or age <= USAGE_FETCH_INTERVAL:
        return
    lock = state_dir("accounts", account, "fetch.lock")
    try:
        os.makedirs(os.path.dirname(lock), mode=0o700, exist_ok=True)
        if time.time() - os.stat(lock).st_mtime <= USAGE_FETCH_INTERVAL:
            return  # a fetch was attempted recently enough, or a rate limit said to wait
        os.unlink(lock)
    except OSError:
        pass  # absent, or already taken by a racing render
    try:
        os.close(os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    except OSError:
        return  # another render claimed it first
    try:
        subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--fetch-usage", account],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except OSError:
        pass


def credential_service():
    """The Keychain service name Claude Code stores this config dir's OAuth credentials under.

    `Claude Code-credentials`, with `-` and the first eight hex digits of the SHA-256 of the
    NFC-normalised directory appended whenever CLAUDE_CONFIG_DIR is set, so that several logins can
    coexist. Read out of the bundle; worth re-checking after an upgrade.
    """
    import unicodedata  # the detached fetch is the only caller, so renders never import it

    directory = os.environ.get("CLAUDE_CONFIG_DIR")
    if not directory:
        return "Claude Code-credentials"
    normalised = unicodedata.normalize("NFC", os.path.normpath(os.path.expanduser(directory)))
    return "Claude Code-credentials-" + hashlib.sha256(normalised.encode()).hexdigest()[:8]


def access_token():
    """The current login's OAuth access token, or None when it is missing or has expired.

    Read only, never renewed. A running Claude Code renews its own token, and this script runs only
    beneath one, so an expired token means the next API response is about to replace it; renewing
    it here could rotate the refresh token out from under Claude Code. macOS keeps the credentials
    in the Keychain, other platforms in .credentials.json inside the config dir.
    """
    import getpass  # the detached fetch is the only caller, so renders never import it

    try:
        if sys.platform == "darwin":
            user = os.environ.get("USER") or getpass.getuser()
            found = subprocess.run(
                ["security", "find-generic-password", "-s", credential_service(), "-a", user, "-w"],
                capture_output=True,
                text=True,
                timeout=FETCH_TIMEOUT,
                check=False,
            )
            blob = json.loads(found.stdout) if found.returncode == 0 else {}
        else:
            claude_dir = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude")
            blob = read_json(os.path.join(claude_dir, ".credentials.json"))
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    oauth = (blob.get("claudeAiOauth") if isinstance(blob, dict) else None) or {}
    expires = oauth.get("expiresAt")
    if expires and expires / 1000 <= time.time():
        return None
    return oauth.get("accessToken")


def fetch_usage(account):
    """Fetch the usage endpoint for account and record the answer; the detached child's whole job.

    The answer is recorded only if the login is still the account the fetch was started for. The
    token is read from whatever is logged in now, so a `/login` between the render and the request
    would otherwise file one account's figures under the other. For the same reason the login is
    read from .claude.json alone, and not through session_config.

    A 429 moves the lock's timestamp forward, so the renders that follow wait before trying again
    instead of retrying on the usual cadence. The wait is the Retry-After it carries, but never
    less than USAGE_RATE_LIMIT_BACKOFF. The endpoint usually sends `Retry-After: 0`, which taken at
    its word has every render in every session retry at once, a request every few seconds. After
    repeated 429s it has sent a Retry-After of an hour, which is honoured in full.
    """
    # Imported here rather than at the top: urllib.request alone takes about as long to import as a
    # whole render does to run, and only this detached child ever makes a request.
    import urllib.error
    import urllib.request

    token = access_token()
    if not token:
        log_fetch(account, "no_token")
        return
    request = urllib.request.Request(
        USAGE_ENDPOINT,
        headers={
            "Authorization": "Bearer " + token,
            "anthropic-beta": OAUTH_BETA,
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=FETCH_TIMEOUT) as response:
            usage = json.load(response)
    except urllib.error.HTTPError as exc:
        log_fetch(account, exc.code, exc.headers.get("retry-after"))
        if exc.code == 429:
            try:
                wait = max(float(exc.headers.get("retry-after") or 0), USAGE_RATE_LIMIT_BACKOFF)
                resume = time.time() + wait - USAGE_FETCH_INTERVAL
                os.utime(state_dir("accounts", account, "fetch.lock"), (resume, resume))
            except (OSError, ValueError):
                pass
        return
    except (OSError, ValueError) as exc:
        log_fetch(account, type(exc).__name__)
        return
    if not isinstance(usage, dict) or account_uuid(claude_config()) != account:
        log_fetch(account, "discarded")
        return
    log_fetch(account, 200)
    now = time.time()
    path = state_dir("accounts", account, "usage.json")
    previous = (read_json(path).get("usage") or {}).get("limits")
    write_json(path, {"fetched_at": now, "usage": usage})
    if limits_moved(previous, usage.get("limits")):
        append_history(account, {"t": now, "source": "endpoint", "limits": usage.get("limits")})
    prune(account)


def limits_moved(before, after):
    """Whether two answers' limits differ in anything but the precision of their reset times.

    The endpoint computes resets_at afresh on every request, to the microsecond, so comparing the
    answers whole would find a change in every fetch and write a history row a minute. What counts
    is each window's kind, model, percentage and the minute it resets.
    """

    def key(limits):
        return [
            (
                limit.get("kind"),
                ((limit.get("scope") or {}).get("model") or {}).get("display_name"),
                limit.get("percent"),
                round(iso_epoch(limit.get("resets_at")) / 60),
            )
            for limit in limits or []
            if isinstance(limit, dict)
        ]

    return key(before) != key(after)


# ── recording ─────────────────────────────────────────────────────────────────
#
# Every render records quota data for the quota MCP server, which reports what this line shows and
# how fast it is moving. The schemas in mcp/quota/schemas/ define the files; RECORDING.md beside
# this script describes how they are written.

RECORD_SCHEMA = 1
KEEP_SESSIONS = 7 * 86400  # a session file untouched for this long is deleted
KEEP_HISTORY = 9 * 86400  # history outlives the seven-day window it describes, with a day's margin


def append_history(account, row, directory="history"):
    """Append row to one of the account's day files, for the UTC day it was taken.

    One file per day, so pruning deletes whole files and never rewrites one that a render in
    another session may be appending to at that moment. directory is "history" for the readings
    the MCP server reads, or "fetches" for the fetch log.
    """
    day = time.strftime("%Y-%m-%d", time.gmtime(row["t"]))
    path = state_dir("accounts", account, directory, f"{day}.jsonl")
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with open(path, "a") as f:
        f.write(json.dumps(row) + "\n")


def log_fetch(account, status, retry_after=None):
    """Append one attempt to fetch the usage endpoint to the account's fetch log.

    The endpoint's rate limit is undocumented, so this is the record of what it accepts: the time
    of every attempt, its HTTP status or the reason no status came back, and any Retry-After.
    Nothing reads it but a person working out how often a fetch can be made.
    """
    row = {"t": time.time(), "status": status}
    if retry_after is not None:
        row["retry_after"] = retry_after
    append_history(account, row, directory="fetches")


def prune(account):
    """Delete session files, history days and fetch-log days old enough to be of no more use."""
    now = time.time()
    for directory, keep in (
        (state_dir("sessions"), KEEP_SESSIONS),
        (state_dir("accounts", account, "history"), KEEP_HISTORY),
        (state_dir("accounts", account, "fetches"), KEEP_HISTORY),
    ):
        try:
            names = os.listdir(directory)
        except OSError:
            continue
        for name in names:
            path = os.path.join(directory, name)
            with contextlib.suppress(OSError):
                if now - os.stat(path).st_mtime > keep:
                    os.unlink(path)


def record(data, cfg):
    """Write this session's latest reading, and append to its account's history when it moved.

    The session file is rewritten on every render, so its rendered_at says whether the line is
    still being drawn. Two further fields say whether its reading can be trusted, because the
    payload's rate_limits is only the last API response's, repeated on every render until the next
    one arrives:

    - response_at moves when a new API response arrives, which is when the token counts and cost
      in the payload change. An idle re-render leaves them alone.
    - matches_login says whether the reading is the logged-in account's; see login_owns.

    A history row is appended on a response that moved a reading the login owns, and on the first
    such response after the reading came to match the login, so an idle session writes nothing
    however often it re-renders. That first row anchors the history: a reading that has not moved
    since it is a measured rate of zero, where no row at all would leave the rate unknown. A
    reading left over from before `/login` is never filed under the account that replaced it.
    """
    session = data.get("session_id")
    if not session:
        return
    now = time.time()
    path = state_dir("sessions", f"{session}.json")
    previous = read_json(path)
    account = account_uuid(cfg)
    limits = data.get("rate_limits") or {}
    windows = {key: limits[key] for key in ("five_hour", "seven_day") if limits.get(key)} or None
    cw = data.get("context_window") or {}
    marker = [
        (data.get("cost") or {}).get("total_cost_usd"),
        cw.get("total_input_tokens"),
        cw.get("total_output_tokens"),
    ]
    responded = bool(previous) and previous.get("marker") != marker
    owned = login_owns(account, windows)
    current = {
        "schema": RECORD_SCHEMA,
        "session_id": session,
        "claude_pid": os.environ.get("CLAUDE_PID"),
        "account_uuid": account,
        "account_label": claude_account(cfg),
        "rendered_at": now,
        "response_at": now if responded else previous.get("response_at"),
        "matches_login": owned,
        "marker": marker,
        "rate_limits": windows,
        "transcript_path": data.get("transcript_path"),
        "context": context_reading(data),
    }
    write_json(path, current)
    moved = windows != previous.get("rate_limits")
    if responded and owned and (moved or not previous.get("matches_login")):
        append_history(account, {"t": now, "source": "payload", "session_id": session, **windows})


def context_reading(data):
    """The main conversation's context as of its last API response, or None before the first one.

    The same figures the ctx gauge is drawn from, so the quota server can report them. A
    subagent's context is not in the payload; the server reads that from the subagent's transcript.
    """
    cw = data.get("context_window") or {}
    used, size = cw.get("total_input_tokens"), cw.get("context_window_size")
    if not used or not size:
        return None
    return {
        "model": (data.get("model") or {}).get("id"),
        "used_tokens": used,
        "window_tokens": size,
        "compacts_at_tokens": compact_threshold(size)[0],
    }


def login_owns(account, windows):
    """Whether windows, the payload's plan reading, belong to account, the login .claude.json names.

    After `/login` a session can go on reporting the previous login's figures for several
    responses, not only until its next one: the session that ran `/login` switches at once, but
    the others take a while. The payload names no account, so the reading is matched against the
    account's own figures instead. The seven-day window resets at one fixed instant for the whole
    week, a different one for every account, and the usage endpoint reports it for the login.

    A login whose first fetch has not landed yet has nothing to match against, so its readings are
    unconfirmed for the few seconds that takes.
    """
    if not account or not windows or "seven_day" not in windows:
        return False
    usage = read_json(state_dir("accounts", account, "usage.json")).get("usage") or {}
    weekly = iso_epoch((usage.get("seven_day") or {}).get("resets_at"))
    reading = windows["seven_day"].get("resets_at") or 0
    return bool(weekly) and abs(weekly - reading) <= SAME_RESET


def model_windows(usage):
    """[(model name, percent used, epoch it resets)] for each per-model quota window.

    Some plans meter a model against its own allowance as well as the plan's. That allowance runs
    out well before the seven-day plan window does, so the plan gauge alone gives a reassuring
    number right up to the point the model stops answering. The payload's rate_limits carries only
    the five-hour and seven-day plan windows, and no per-model figure reaches this script any other
    way.

    A window whose reset has passed is dropped. Age alone is not grounds for that: a weekly figure
    moves slowly, so an old reading is roughly right and worth showing marked. A reading from a
    window that has since rolled over is not old but wrong, and the percentage it reports belongs
    to a week that has already ended.

    Windows are returned least-used first. Every one of them shares a place in DROP_ORDER, so on a
    narrow terminal the list is trimmed from the front, and the window closest to running out is
    the last to go. That ordering is also what lets the shared reset marker sit on the last window
    of the run below: the window carrying it is the last one dropped.

    A weekly window resets at the same instant as the plan's own seven-day window, to well under a
    second, so the caller draws the pair as one gauge rather than repeating the reset.
    """
    # The schema does not stop a model appearing under more than one window. Only the tightest is
    # worth a slot on the line, and its reset time is what says which window that slot is showing.
    worst = {}
    for limit in usage.get("limits") or []:
        name = (((limit.get("scope") or {}).get("model") or {}).get("display_name") or "").strip()
        pct, reset = limit.get("percent"), iso_epoch(limit.get("resets_at"))
        if not name or not isinstance(pct, (int, float)) or 0 < reset <= time.time():
            continue
        if name not in worst or pct > worst[name][0]:
            worst[name] = (pct, reset)
    return sorted(((n, p, r) for n, (p, r) in worst.items()), key=lambda w: w[1])


def cached_limits(usage):
    """The plan's five-hour and seven-day windows from the usage endpoint's answer, in the payload's
    rate_limits shape, for a host whose payload carries none.

    A window whose reset has passed is dropped, as in model_windows: its percentage belongs to a
    window that has already ended. An old reading is kept, because the payload's rate_limits is
    also what starts a fetch, so dropping it would stop the cache from ever being refreshed.
    """
    limits = {}
    for key in ("five_hour", "seven_day"):
        w = usage.get(key)
        if not isinstance(w, dict) or not isinstance(w.get("utilization"), (int, float)):
            continue
        reset = iso_epoch(w.get("resets_at"))
        if 0 < reset <= time.time():
            continue
        limits[key] = {"used_percentage": w["utilization"], "resets_at": reset}
    return limits


OUTPUT_RESERVE = 20000  # min(max_output_tokens, 20000) is held back for the reply
COMPACT_FLOOR = 13000  # auto-compaction fires this far below the usable window by default


def compact_threshold(size):
    """(tokens at which auto-compaction fires, whether the env override set that figure).

        usable    = context_window_size - min(max_output_tokens, 20000)
        threshold = min(floor(usable * pct/100), usable - 13000)   # pct set
                  = usable - 13000                                 # pct absent

    Context is reported against this rather than the raw window because the raw figure answers a
    question nobody has. What matters is how close the session is to being compacted, and that
    happens well before the window fills. Both constants are read out of the bundle, so they are
    worth re-checking after an upgrade.

    The second element is true only when the override is the binding constraint, not merely set: at
    a high enough percentage the built-in floor is the lower of the two and the override changes
    nothing, so labelling the threshold as configured would be wrong.
    """
    if not size:
        return 0, False
    max_out = env_num("CLAUDE_CODE_MAX_OUTPUT_TOKENS", OUTPUT_RESERVE)
    usable = size - min(max_out, OUTPUT_RESERVE)
    built_in = usable - COMPACT_FLOOR
    pct = env_num("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", 0, float)
    threshold = min(int(usable * pct / 100), built_in) if 0 < pct <= 100 else built_in
    return max(0, threshold), threshold < built_in


def terminal_width():
    """Columns of the controlling terminal, or 0 if it cannot be determined.

    shutil.get_terminal_size() inspects stdout, which Claude Code always hands us as a pipe, so it
    reports nothing useful here. The controlling terminal has to be asked directly. Returning 0 is
    a safe answer: the layout then skips justification rather than padding to a guessed width.
    """
    cols = env_num("COLUMNS", 0)
    if cols > 0:
        return cols
    try:
        with open("/dev/tty") as tty:
            return os.get_terminal_size(tty.fileno()).columns
    except Exception:
        return 0


DEFAULT_PADDING = 0  # what the host applies when statusLine.padding is unset


def status_padding():
    """Columns Claude Code indents the rendered line by, from statusLine.padding.

    Padding is applied by the host after this script returns, so justifying to the full terminal
    width overflows by that much and the tail gets clipped. Whether the host pads one side or both
    is not evident from the bundle, so this budgets for both -- overshooting costs two columns,
    undershooting costs the end of the line.
    """
    cfg = os.path.join(
        os.environ.get("CLAUDE_CONFIG_DIR", os.path.join(HOME, ".claude")), "settings.json"
    )
    try:
        pad = (read_json(cfg).get("statusLine") or {}).get("padding")
        return max(0, int(pad)) if pad is not None else DEFAULT_PADDING
    except Exception:
        return DEFAULT_PADDING


def render_width():
    """Columns this script may actually fill.

    Two separate insets eat into the terminal width. statusLine.padding is applied by the host as
    paddingX, costing twice its value; ancestors in the layout add more, which is not discoverable
    from the payload -- it carries no width and no padding -- so it is measured instead. Overshoot
    by even one column and the host, which renders with wrap="truncate", eats the tail of the line.

    To re-measure: CLAUDE_STATUSLINE_RULER=1 emits a column ruler ending in '#'. If the '#' shows,
    the budget is right; if it is clipped, raise CLAUDE_STATUSLINE_CHROME by the missing count.
    """
    w = terminal_width()
    if w <= 0:
        return 0
    chrome = env_num("CLAUDE_STATUSLINE_CHROME", 4)
    return max(20, w - 2 * status_padding() - max(0, chrome))


# ── layout ────────────────────────────────────────────────────────────────────

LEFT, CENTRE, RIGHT = 0, 1, 2

# One separator per section. They read alike today, and the reader is better served by a line that
# divides every item the same way than by a section boundary drawn in punctuation.
SEPARATORS = (" | ", " | ", " | ")

# Two gauges reporting one window are joined with this instead of their section's separator. The bar
# divides independent items the whole line over, so a different mark is what says these two are not
# independent, and that the reset marker written once at the end of the run covers all of them. It
# is three columns wide, the same as the separator, so joining costs the layout nothing.
SHARED_JOIN = " · "

# The sections take the item separator in place of whitespace once the line is too tight to space
# them apart. A gap no wider than the separator would set the sections apart less clearly than the
# separator does, for no saving in width.
SECTION_JOIN = " | "
MIN_GAP = len(SECTION_JOIN) + 1

WEEKLY = "weekly"  # group tag for the gauges the plan's seven-day reset is shared across
SAME_RESET = 60  # seconds apart within which two windows reset at the same instant

# Drop order when the line will not fit: the first name goes first.
DROP_ORDER = ("dirs", "think", "effort", "pr", "7d", "model_quota", "account", "5h", "ctx", "model")


def build(data, cfg):
    """Return [(priority, section, text, group)], priority being the item's place in DROP_ORDER.

    The group is None for an item that stands on its own, and a tag shared with the neighbours it
    reports one window alongside.
    """
    g = data.get
    out = []

    def add(name, section, text, group=None):
        if text:
            out.append((DROP_ORDER.index(name), section, text, group))

    # ── Left: gauges ──────────────────────────────────────────────────────────
    cw = g("context_window") or {}
    size = cw.get("context_window_size") or 0
    # Against the auto-compaction threshold, so 100% is the moment the session gets compacted, not
    # the moment the window is full. Falls back to the payload's own figure when the tokens are
    # missing, which is the case before the first API response.
    used = cw.get("total_input_tokens") or 0
    thresh, configured = compact_threshold(size)
    ctx = round(used / thresh * 100) if used and thresh > 0 else int(cw.get("used_percentage") or 0)
    # The percent is against the threshold, so the threshold is the denominator shown -- a percent
    # of a number the reader cannot see is not checkable. The window follows it because the pair is
    # what says how much of the model has been given away, and AC marks a threshold the environment
    # set rather than the built-in floor.
    scale = (
        f" {'AC ' if configured else ''}{tokens(thresh)}/{tokens(size)}" if thresh and size else ""
    )
    add("ctx", LEFT, f"ctx {ctx}%{scale}")

    # The per-model weekly windows reset at the same instant as the plan's seven-day window, so the
    # gauges beside each other were reporting one reset twice. The matching windows are joined to
    # the 7d gauge and the marker is written once, at the end of the run. Only a run starting at the
    # first window can be joined: a window on some other cadence sits between the gauges as an
    # ordinary item, and a marker past it would no longer read as the 7d gauge's reset.
    usage, age = session_usage(cfg)
    windows = model_windows(usage)
    limits = g("rate_limits") or {}
    weekly_reset = (limits.get("seven_day") or {}).get("resets_at") or 0
    shared = 0
    for _, _, reset in windows:
        if not weekly_reset or not reset or abs(reset - weekly_reset) > SAME_RESET:
            break
        shared += 1

    for key, short in (("five_hour", "5h"), ("seven_day", "7d")):
        w = limits.get(key)
        if not w:
            continue
        pct = int(w.get("used_percentage") or 0)
        # The 7d gauge gives up its marker to the run it is joined to. Nothing is lost when the line
        # narrows, because DROP_ORDER takes 7d before any model gauge: the run outlives it.
        joined = short == "7d" and shared > 0
        left = "" if joined else until(w.get("resets_at"))
        add(
            short,
            LEFT,
            f"{short} {pct}% {left}" if left else f"{short} {pct}%",
            WEEKLY if joined else None,
        )

    # Lower-cased to read as a gauge alongside 5h and 7d rather than as a second model name; the
    # one on the right is what is answering, this is what it is spending.
    #
    # STL replaces the reading rather than qualifying it. A figure this old is one the refresh
    # below should already have replaced, so the honest report is that the number is unknown
    # rather than a number carrying a warning, which still invites being read. It is the width of
    # the percentage it stands in for, so the line does not shift as it comes and goes.
    stale = age > USAGE_STALE_AFTER
    for i, (name, pct, reset) in enumerate(windows):
        gauge = f"{name.lower()} {'STL' if stale else str(int(pct)) + '%'}"
        # A window joined to the 7d gauge shows no marker until the end of the run, where the reset
        # is taken from the payload rather than the cache -- the payload arrives fresh every render,
        # so the marker stays right even when the percentage beside it has gone stale.
        joined = i < shared
        if joined:
            left = until(weekly_reset) if i == shared - 1 else ""
        else:
            left = until(reset)
        add("model_quota", LEFT, f"{gauge} {left}" if left else gauge, WEEKLY if joined else None)
    # The payload's rate_limits is the test for whether this account has plan limits at all, so it
    # is what says a fetch is worth starting, whatever state the recorded figures are in.
    refresh_usage(age, bool(limits), cfg)

    # ── Centre: where ─────────────────────────────────────────────────────────
    pr = g("pr") or {}
    if pr.get("number"):
        state = {"approved": "✓", "changes_requested": "✗", "pending": "…", "draft": "◌"}.get(
            pr.get("review_state"), ""
        )
        label = f"{state} PR {pr['number']}" if state else f"PR {pr['number']}"
        add("pr", CENTRE, link(label, pr.get("url")))

    extra = len((g("workspace") or {}).get("added_dirs") or [])
    add("dirs", CENTRE, f"+{extra}dir" if extra else "")

    # ── Right: what is answering, and on whose quota ──────────────────────────
    # The payload never says which account is authenticated, and mistaking one for the other means
    # spending the wrong quota -- so this outranks the repo and PR badges.
    add("account", RIGHT, claude_account(cfg))

    add("model", RIGHT, (g("model") or {}).get("display_name"))
    add("effort", RIGHT, (g("effort") or {}).get("level"))
    add("think", RIGHT, "think" if (g("thinking") or {}).get("enabled") else "")
    return out


def assemble(items):
    """Each section's text, its items joined by its separator.

    Two neighbours tagged with the same group take SHARED_JOIN instead, which is why the tag is
    consulted here rather than baked into the text: an item whose partner has been dropped is no
    longer beside it, and falls back to the ordinary separator on its own.
    """
    sections = []
    for s, sep in enumerate(SEPARATORS):
        text, previous = "", None
        for _, sec, item, group in items:
            if sec != s:
                continue
            if text:
                text += SHARED_JOIN if group and group == previous else sep
            text += item
            previous = group
        sections.append(text)
    return sections


def justify(left, centre, right, width):
    """Left/centre/right across the terminal, the centre section centred where the gaps allow.

    While there is room for every gap to be at least MIN_GAP wide, whitespace sets the sections
    apart. Below that, the whitespace collapses and the sections are joined by SECTION_JOIN, so the
    line divides every item the same way. That joined line may still be too wide, which fit() is
    left to resolve by dropping items.
    """
    parts = [p for p in (left, centre, right) if p]
    slack = width - sum(visible_len(p) for p in parts)
    if width <= 0 or slack < (len(parts) - 1) * MIN_GAP:
        return SECTION_JOIN.join(parts)
    if not centre:
        return left + " " * slack + right
    lead = (width - visible_len(centre)) // 2 - visible_len(left)
    lead = min(max(lead, MIN_GAP if left else 0), slack - (MIN_GAP if right else 0))
    return left + " " * lead + centre + " " * (slack - lead) + right


def fit(data, width, cfg):
    """Drop the least important items until it fits.

    A status line that overflows wraps or truncates at an arbitrary point, so choosing what to lose
    beats letting the terminal choose.
    """
    items = build(data, cfg)
    while items:
        line = justify(*assemble(items), width)
        if width <= 0 or visible_len(line) <= width:
            return line
        items.remove(min(items, key=lambda i: i[0]))
    return ""


def sections(data, cfg):
    """The line's parts as JSON, for a host that lays them out itself rather than in a terminal row.

    The context gauge is split from the quota gauges it shares the left section with, so the host
    can place the two apart. Nothing is dropped to fit, because the host has no width to give.
    """
    items = build(data, cfg)
    context = [i for i in items if DROP_ORDER[i[0]] == "ctx"]
    quota, where, who = assemble([i for i in items if DROP_ORDER[i[0]] != "ctx"])
    return json.dumps(
        {"context": assemble(context)[LEFT], "quota": quota, "where": where, "who": who},
        ensure_ascii=False,
    )


def main(record_only, use_cached_limits=False, as_sections=False):
    try:
        data = json.load(sys.stdin)
    except Exception:
        return ""  # no payload: nothing sensible to draw
    login = claude_config()
    with contextlib.suppress(Exception):
        remember_label(login)
    cfg = session_config(login)
    # A recording that fails must not cost the line. The MCP server that reads it reports a
    # recording gone stale as an error, so a failure here still surfaces where it matters.
    with contextlib.suppress(Exception):
        record(data, cfg)
    # Filled in after recording, so a window read from the cache is never recorded as the payload's.
    if use_cached_limits and not data.get("rate_limits"):
        data["rate_limits"] = cached_limits(session_usage(cfg)[0])
    if record_only:
        # Nothing is drawn, but the per-model figures are still kept fresh for the MCP server.
        _, age = session_usage(cfg)
        refresh_usage(age, bool(data.get("rate_limits")), cfg)
        return ""
    if as_sections:
        return sections(data, cfg)
    width = render_width()
    if os.environ.get("CLAUDE_STATUSLINE_RULER"):
        # Every tenth column is marked; the final column is '#'. Whether '#' survives tells you
        # exactly how many columns the host chrome is really taking.
        return "".join(str(c // 10 % 10) if c % 10 == 0 else "." for c in range(1, width)) + "#"
    return fit(data, width, cfg)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fetch-usage"]:
        # The detached child refresh_usage starts. Nobody reads its output or its exit status.
        with contextlib.suppress(Exception):
            fetch_usage(sys.argv[2])
        sys.exit(0)
    record_only = "--record-only" in sys.argv[1:]
    try:
        line = main(
            record_only, "--cached-limits" in sys.argv[1:], "--sections" in sys.argv[1:]
        )
    except Exception as exc:
        # Never blank the line over a rendering bug; show enough to debug it. A record-only run
        # draws nothing even then: it stands in for having no status line at all.
        line = "" if record_only else f"statusline error: {type(exc).__name__}: {exc}"[:200]
    if line:
        print(line)
    sys.exit(0)
