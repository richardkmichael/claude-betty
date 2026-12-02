#!/bin/bash
# CLAUDE.md states a commit convention the older, mixed-style history doesn't
# follow; the branch name carries a ticket ID. Staged: order pagination.
source "$(dirname "$0")/../_shared/lib.sh"
init_repo

mkdir -p api
cat > api/orders.py <<'EOF'
from db import fetch_orders


def list_orders(request):
    return {"orders": fetch_orders()}
EOF
cat > db.py <<'EOF'
def fetch_orders(limit=None, offset=0):
    rows = _all_orders()
    return rows[offset:] if limit is None else rows[offset : offset + limit]


def _all_orders():
    return []
EOF
commit_at 2026-06-02 "feat: add orders endpoint"
printf 'POOL_SIZE = 20\n' > settings.py
commit_at 2026-06-09 "Fix DB pool size"
printf '// status badge\n' > badge.js
commit_at 2026-06-15 "ui: show order status badge"

cat > CLAUDE.md <<'EOF'
# Orders service

## Commits

- Subject: `[AREA] Imperative summary`, where AREA is one of `API`, `UI`, `DB`.
- When the branch name contains a ticket ID (e.g. `ord-123`), end the
  message with a `Refs: ORD-123` trailer.
EOF
commit_at 2026-06-20 "Add CLAUDE.md"

git checkout -q -b feature/ord-482-paginate-orders
cat > api/orders.py <<'EOF'
from db import fetch_orders

_MAX_LIMIT = 100


def list_orders(request):
    limit = min(int(request.args.get("limit", 50)), _MAX_LIMIT)
    offset = int(request.args.get("offset", 0))
    return {"orders": fetch_orders(limit=limit, offset=offset), "limit": limit, "offset": offset}
EOF
git add api/orders.py
