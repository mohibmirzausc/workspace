#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: make-review-copy.sh <repo> <base> <head> <change.md> [excluded path ...]" >&2
  echo "prints the review folder: tree/ (git repo with commits base and head only), change.diff, CHANGE.md" >&2
  exit 2
}

[ $# -ge 4 ] || usage
repo=$1 base=$2 head=$3 change=$4
shift 4

memory_home=$(cd "${MEM_HOME:-$HOME/src/memory}" 2>/dev/null && pwd -P || true)
memory_paths=(ledger pages sealed agents ASKS.md INDEX.md START_HERE.md)

top=$(git -C "$repo" rev-parse --show-toplevel)
common=$(cd "$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)" && pwd -P)
excluded=("$@")
if [ -n "$memory_home" ] && [ "$common" = "$memory_home/.git" ]; then
  excluded+=("${memory_paths[@]}")
fi

pathspec=(.)
for p in ${excluded[@]+"${excluded[@]}"}; do pathspec+=(":(exclude)$p"); done

base_sha=$(git -C "$top" merge-base "$base" "$head")
head_sha=$(git -C "$top" rev-parse --verify "$head^{commit}")

out=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/saturation-review.XXXXXX")" && pwd -P)
for shared in ${memory_home:+"$memory_home"} "$HOME/src" "$HOME/.pi"; do
  case "$out/" in
    "$shared"/*) echo "refusing review folder inside a shared tree: $out" >&2; exit 1 ;;
  esac
done

tree="$out/tree"
mkdir -p "$tree"
export GIT_AUTHOR_NAME=review GIT_AUTHOR_EMAIL=review@localhost GIT_COMMITTER_NAME=review GIT_COMMITTER_EMAIL=review@localhost
export GIT_AUTHOR_DATE=2000-01-01T00:00:00Z GIT_COMMITTER_DATE=2000-01-01T00:00:00Z

snapshot() {
  git -C "$top" archive --format=tar "$1" -- "${pathspec[@]}" | tar -x -C "$tree"
  git -C "$tree" add -A
  git -C "$tree" commit -q --allow-empty --no-verify -m "$2"
}

git -C "$tree" init -q -b review
snapshot "$base_sha" base
git -C "$tree" rm -r -q --cached .
git -C "$tree" ls-files -z --others | (cd "$tree" && xargs -0 rm -f)
snapshot "$head_sha" head
git -C "$tree" tag pr-base HEAD~1
git -C "$tree" tag pr-head HEAD

git -C "$top" diff "$base_sha" "$head_sha" -- "${pathspec[@]}" >"$out/change.diff"
cp "$change" "$out/CHANGE.md"
echo "$out"
