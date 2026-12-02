#!/bin/bash
# A feature branch of three commits (add, wip fix, rename) to be squashed.
source "$(dirname "$0")/../_shared/lib.sh"
init_repo

cat > client.py <<'EOF'
import urllib.request


def get(url):
    return urllib.request.urlopen(url, timeout=5).read()
EOF
commit_at 2026-05-01 "feat: add HTTP client"
printf '# client\n' > README.md
commit_at 2026-05-04 "docs: add README"

git checkout -q -b feat/retry
cat > retry.py <<'EOF'
import time


def retry(fn, retry_count=3, delay=0.5):
    for attempt in range(retry_count - 1):
        try:
            return fn()
        except OSError:
            time.sleep(delay * 2**attempt)
    return fn()
EOF
commit_at 2026-05-10 "add retry helper"

sed -i.bak 's/range(retry_count - 1)/range(retry_count)/' retry.py && rm retry.py.bak
commit_at 2026-05-10 "wip"

cat > retry.py <<'EOF'
import time


def retry(fn, max_attempts=3, delay=0.5):
    """Call `fn`, retrying on `OSError` with exponential backoff."""
    for attempt in range(max_attempts - 1):
        try:
            return fn()
        except OSError:
            time.sleep(delay * 2**attempt)
    return fn()
EOF
cat > client.py <<'EOF'
import urllib.request

from retry import retry


def get(url):
    return retry(lambda: urllib.request.urlopen(url, timeout=5).read())
EOF
commit_at 2026-05-11 "rename retry_count to max_attempts, use it in client"
