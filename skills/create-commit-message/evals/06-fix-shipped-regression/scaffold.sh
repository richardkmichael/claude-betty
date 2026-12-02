#!/bin/bash
# A commit on main introduced a unit bug ("90s" parsed as 90 minutes); later
# commits followed. Staged: the fix. Fixed dates make the hashes reproducible.
source "$(dirname "$0")/../_shared/lib.sh"
init_repo

cat > durations.py <<'EOF'
def parse_duration(text: str) -> int:
    """Parse a duration in seconds."""
    return int(text)
EOF
commit_at 2026-09-01 "Add duration parsing for timeouts"

cat > durations.py <<'EOF'
_UNIT_SECONDS = {"s": 60, "m": 60, "h": 3600}


def parse_duration(text: str) -> int:
    """Parse a duration such as `90s`, `5m` or `2h` into seconds.

    A bare number is taken as seconds.
    """
    if text[-1] in _UNIT_SECONDS:
        return int(text[:-1]) * _UNIT_SECONDS[text[-1]]
    return int(text)
EOF
commit_at 2026-10-14 "Parse durations with units

Timeouts in the config are easier to read as \`5m\` than \`300\`. Accept an
optional \`s\`, \`m\` or \`h\` suffix; a bare number stays seconds."

cat > config.py <<'EOF'
from durations import parse_duration

DEFAULT_TIMEOUT = parse_duration("30s")
EOF
commit_at 2026-10-20 "Read the default timeout through parse_duration"
printf '# timeouts\n' > README.md
commit_at 2026-11-02 "Document timeout syntax"

sed -i.bak 's/"s": 60/"s": 1/' durations.py && rm durations.py.bak
cat > test_durations.py <<'EOF'
from durations import parse_duration


def test_units():
    assert parse_duration("90s") == 90
    assert parse_duration("5m") == 300
    assert parse_duration("2h") == 7200
EOF
git add durations.py test_durations.py
