#!/usr/bin/env bash
# Commit the given paths and push, surviving other workflows that pushed first.
#
# usage: bash .github/scripts/push-with-retry.sh "<commit message>" "<rebuild command>" <path>...
#
# The daily and weekly runs each rebuild site/ (every page carries a build
# timestamp), and they run in different concurrency groups, so two of them can
# push at once. A plain `git pull --rebase` then hits a content conflict in
# site/*.html and leaves a rebase in progress, and every retry fails at once.
#
# Here a failed rebase is ABORTED. If a rebuild command is given, the paths are
# DERIVED files: the local commit is dropped, the branch moves to the remote tip,
# the rebuild command regenerates them on top of it, and the commit is retried.
# With no rebuild command (sealed records, pulled claims and trades) a conflict
# fails loudly and nothing is thrown away silently.
#
# Workflows push sealed records (league/prices, league/transactions) in their OWN
# call, with no rebuild command, before any derived step runs, so a failure in a
# later step can never discard a seal.
set -u
msg="$1"
rebuild="$2"
shift 2

stage() {
  for p in "$@"; do
    if [ -e "$p" ]; then git add "$p"; fi
  done
}

stage "$@"
if git diff --cached --quiet; then
  echo "nothing changed"
  exit 0
fi
git commit -q -m "$msg"

for i in 1 2 3 4 5; do
  # --autostash: files outside <path>... that an earlier step touched must not
  # stop the pull ("You have unstaged changes").
  if git pull --rebase --autostash -q; then
    if git push -q; then
      echo "pushed"
      exit 0
    fi
    # Someone pushed between our pull and our push: back off, then try again.
    sleep $((i * 5))
  else
    git rebase --abort 2>/dev/null || true
    if [ -z "$rebuild" ]; then
      echo "rebase conflict on records that cannot be rebuilt; stopping so nothing is lost" >&2
      exit 1
    fi
    echo "rebase conflict on derived files: rebuilding on top of the remote"
    git reset -q --hard "@{u}"
    bash -c "$rebuild" || exit 1
    stage "$@"
    if git diff --cached --quiet; then
      echo "nothing changed after rebuilding"
      exit 0
    fi
    git commit -q -m "$msg"
  fi
done
echo "could not push after 5 attempts" >&2
exit 1
