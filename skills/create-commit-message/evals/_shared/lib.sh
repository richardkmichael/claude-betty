# Helpers for building a case's fixture repository in the sandbox working
# directory. Identity and dates are fixed so commit hashes are reproducible,
# which lets a grader match a citation of a specific commit.
set -euo pipefail

export GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME="Dana Developer" GIT_AUTHOR_EMAIL="dana@example.com"
export GIT_COMMITTER_NAME="Dana Developer" GIT_COMMITTER_EMAIL="dana@example.com"

init_repo() {
    git init -q -b main
    git config user.name "Dana Developer"
    git config user.email "dana@example.com"
    git config commit.gpgsign false
}

# commit_at <YYYY-MM-DD> <message>: commit everything in the tree at a fixed date.
commit_at() {
    git add .
    GIT_AUTHOR_DATE="$1T10:00:00+0000" GIT_COMMITTER_DATE="$1T10:00:00+0000" \
        git commit -q -F - <<<"$2"
}
