#!/bin/bash
# Staged: three unrelated changes (flag rename, parser fix, dependency bump).
source "$(dirname "$0")/../_shared/lib.sh"
init_repo

cat > pyproject.toml <<'EOF'
[project]
name = "confy"
version = "0.4.0"
dependencies = ["click>=8.0"]
EOF
cat > parser.py <<'EOF'
def parse(text: str) -> dict[str, str]:
    """Parse `key = value` lines, ignoring blank lines and comments."""
    result = {}
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, _, value = line.partition("=")
        result[key] = value.strip()
    return result
EOF
cat > cli.py <<'EOF'
import click

from parser import parse


@click.command()
@click.option("--verbose", is_flag=True, help="Print each parsed key.")
@click.argument("path")
def main(verbose: bool, path: str) -> None:
    config = parse(open(path).read())
    if verbose:
        for key in config:
            click.echo(key)
EOF
commit_at 2026-07-01 "Add config parser and CLI"

sed -i.bak 's/result\[key\] = value.strip()/result[key.strip()] = value.strip()/' parser.py
sed -i.bak -e 's/"--verbose"/"--debug"/' -e 's/verbose: bool/debug: bool/' -e 's/if verbose:/if debug:/' cli.py
sed -i.bak 's/click>=8.0/click>=8.1/' pyproject.toml
rm -f ./*.bak
git add parser.py cli.py pyproject.toml
