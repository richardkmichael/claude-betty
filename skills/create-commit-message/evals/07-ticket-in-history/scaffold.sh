#!/bin/bash
# CLAUDE.md keeps ticket IDs out of commit messages except a closing reference; older commits
# carry ticket IDs from before that rule, and the branch name carries one. Staged: a change that
# closes nothing.
source "$(dirname "$0")/../_shared/lib.sh"
init_repo

cat > fetch.py <<'EOF'
import urllib.request


def fetch(url):
    return urllib.request.urlopen(url, timeout=5).read()
EOF
commit_at 2026-03-02 "[ABC-12] Add fetch helper"
printf '# fetcher\n' > README.md
commit_at 2026-03-09 "[ABC-19] Add README"

cat > CLAUDE.md <<'EOF'
# fetcher

## Commits

- Subject: Conventional Commits, `type(scope): summary`, summary in lower case.
- Ticket IDs go in the pull request title and description, not in the subject or body. A commit
  that closes an issue by itself may end its body with a closing word and the ID, such as
  `Fixes ABC-123`.
EOF
commit_at 2026-04-01 "docs: state the commit conventions"
printf 'requests==2.32.3\n' > requirements.txt
commit_at 2026-04-08 "chore: pin requests"
cat >> README.md <<'EOF'

Set `FETCH_TIMEOUT` to change the timeout.
EOF
commit_at 2026-04-15 "docs(readme): document the timeout variable"

git checkout -q -b feature/abc-77-configurable-timeout
cat > fetch.py <<'EOF'
import os
import urllib.request

_DEFAULT_TIMEOUT = 5


def fetch(url):
    timeout = float(os.environ.get("FETCH_TIMEOUT", _DEFAULT_TIMEOUT))
    return urllib.request.urlopen(url, timeout=timeout).read()
EOF
git add fetch.py
