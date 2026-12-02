#!/bin/bash
# Conventional Commits history with bodies; staged: a rounding fix.
source "$(dirname "$0")/../_shared/lib.sh"
init_repo

mkdir -p invoicekit tests
cat > invoicekit/money.py <<'EOF'
"""Currency arithmetic for invoices."""


def convert(amount: float, rate: float) -> float:
    """Convert an amount with an exchange rate, rounded to cents."""
    return round(amount * rate, 2)
EOF
cat > tests/test_money.py <<'EOF'
from invoicekit.money import convert


def test_convert():
    assert convert(10.0, 1.5) == 15.0
EOF
commit_at 2026-09-02 "feat(money): add currency conversion

Invoices issued in EUR must show a USD total for the US entity. Add
\`convert()\` so the CLI can apply the daily rate."

cat > invoicekit/cli.py <<'EOF'
import sys

from invoicekit.money import convert, line_total


def main(path: str) -> int:
    try:
        lines = open(path).read().splitlines()
    except FileNotFoundError:
        print(f"no such invoice: {path}", file=sys.stderr)
        return 1
    total = sum(line_total(float(p), int(q)) for p, q in (l.split(",") for l in lines))
    print(f"{total:.2f}")
    return 0
EOF
cat >> invoicekit/money.py <<'EOF'


def line_total(unit_price: float, quantity: int) -> float:
    """Price of one invoice line, rounded to cents."""
    return round(unit_price * quantity, 2)
EOF
commit_at 2026-09-10 "feat(cli): print invoice totals"

cat > README.md <<'EOF'
# invoicekit

Invoice files are CSV: one `unit_price,quantity` pair per line.
EOF
commit_at 2026-09-18 "docs: describe the invoice file format"

cat > invoicekit/money.py <<'EOF'
"""Currency arithmetic for invoices."""

from decimal import ROUND_HALF_UP, Decimal

_CENT = Decimal("0.01")


def _to_cents(value: Decimal) -> float:
    return float(value.quantize(_CENT, rounding=ROUND_HALF_UP))


def convert(amount: float, rate: float) -> float:
    """Convert an amount with an exchange rate, rounded to cents."""
    return _to_cents(Decimal(str(amount)) * Decimal(str(rate)))


def line_total(unit_price: float, quantity: int) -> float:
    """Price of one invoice line, rounded to cents."""
    return _to_cents(Decimal(str(unit_price)) * quantity)
EOF
cat > tests/test_money.py <<'EOF'
from invoicekit.money import convert, line_total


def test_convert():
    assert convert(10.0, 1.5) == 15.0


def test_half_cent_rounds_up():
    assert line_total(2.675, 1) == 2.68
    assert convert(1.005, 1) == 1.01
EOF
git add invoicekit/money.py tests/test_money.py
