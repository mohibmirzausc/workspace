#!/usr/bin/env bash
set -euo pipefail

exec 3>&1 1>&2

usage() {
  echo "usage: make-review-copy.sh <repo> <base> <head> <change.md> [excluded path ...]"
  echo "prints the review folder: tree/ (git repo with commits pr-base and pr-head only), change.diff, CHANGE.md"
  exit 2
}

fail() {
  echo "make-review-copy: $1"
  exit 1
}

[ $# -ge 4 ] || usage
repo=$1 base=$2 head=$3 change=$4
shift 4
[ -f "$change" ] || fail "no change description at $change"

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CEILING_DIRECTORIES

resolved() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s' "$1"; }
memory_home=$(cd "${MEM_HOME:-$HOME/src/memory}" 2>/dev/null && pwd -P || true)
memory_paths=(ledger pages sealed agents ASKS.md INDEX.md START_HERE.md docs/fleet-backlog.md)
empty_tree=$(git hash-object -t tree /dev/null)

top=$(git -C "$repo" rev-parse --show-toplevel)
common=$(cd "$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)" && pwd -P)
src() { git -C "$top" -c core.autocrlf=false -c core.hooksPath=/dev/null -c submodule.recurse=false "$@"; }
head_sha=$(src rev-parse --verify --quiet "$head^{commit}") || fail "no commit $head in $top"
src rev-parse --verify --quiet "$base^{commit}" >/dev/null || fail "no commit $base in $top"
base_sha=$(src merge-base "$base" "$head") || fail "$base and $head share no history"
[ "$base_sha" != "$head_sha" ] || fail "base already contains head, so the change is empty"

holds_memory() {
  [ -n "$memory_home" ] && [ "$common" = "$memory_home/.git" ] && return 0
  local p
  for p in ledger ASKS.md; do
    src cat-file -e "$head_sha:$p" 2>/dev/null && return 0
    src cat-file -e "$base_sha:$p" 2>/dev/null && return 0
  done
  return 1
}

excluded=("$@")
holds_memory && excluded+=("${memory_paths[@]}")
pathspec=(.)
for p in ${excluded[@]+"${excluded[@]}"}; do pathspec+=(":(exclude)$p"); done

for sha in "$base_sha" "$head_sha"; do
  src diff-tree -r --raw "$empty_tree" "$sha" -- "${pathspec[@]}" | awk '$2 == "160000" { found = 1 } END { exit !found }' &&
    fail "$sha holds a submodule entry, which the review copy cannot hold; exclude its path"
  clash=$(src diff-tree -r --name-only "$empty_tree" "$sha" -- "${pathspec[@]}" | tr '[:upper:]' '[:lower:]' | sort | uniq -d | sed -n 1p)
  [ -z "$clash" ] || fail "$sha holds paths that differ only in letter case ($clash), which a macOS folder cannot hold"
done
src diff-tree -r --quiet "$base_sha" "$head_sha" -- "${pathspec[@]}" &&
  fail "the change is empty once ${excluded[*]:-nothing} is left out"

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
parent=$(cd "${TMPDIR:-/tmp}" && pwd -P)
for shared in ${memory_home:+"$memory_home"} "$(resolved "$HOME/src")" "$(resolved "$HOME/.pi")" "$HOME/src" "$HOME/.pi"; do
  case "$(lower "$parent/")" in
    "$(lower "$shared")"/*) fail "refusing review folder inside a shared tree: $parent" ;;
  esac
done

out=$(cd "$(mktemp -d "$parent/saturation-review.XXXXXX")" && pwd -P)
finished=0
report_unfinished() { [ "$finished" = 1 ] || echo "make-review-copy: failed; the unfinished folder $out is not a review copy"; }
trap report_unfinished EXIT

tree="$out/tree"
mkdir -p "$tree"
export GIT_AUTHOR_NAME=review GIT_AUTHOR_EMAIL=review@localhost GIT_COMMITTER_NAME=review GIT_COMMITTER_EMAIL=review@localhost
export GIT_AUTHOR_DATE=2000-01-01T00:00:00Z GIT_COMMITTER_DATE=2000-01-01T00:00:00Z

snapshot() {
  git -C "$tree" read-tree --empty
  git -C "$tree" clean -ffdxq
  if ! src diff-tree -r --quiet "$empty_tree" "$1" -- "${pathspec[@]}"; then
    GIT_INDEX_FILE="$out/.index" src --attr-source="$empty_tree" --work-tree="$tree" checkout -q --no-recurse-submodules "$1" -- "${pathspec[@]}"
    rm -f "$out/.index"
  fi
  git -C "$tree" add -A -f
  git -C "$tree" commit -q --allow-empty --no-verify --no-gpg-sign -m "$2"
}

git -C "$tree" init -q -b review
snapshot "$base_sha" base
snapshot "$head_sha" head
git -C "$tree" tag pr-base HEAD~1
git -C "$tree" tag pr-head HEAD

src diff-tree -r -p -M "$base_sha" "$head_sha" -- "${pathspec[@]}" >"$out/change.diff"
cp "$change" "$out/CHANGE.md"
finished=1
echo "$out" >&3
