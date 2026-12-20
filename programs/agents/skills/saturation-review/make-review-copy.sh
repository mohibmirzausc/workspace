#!/usr/bin/env bash
set -euo pipefail

exec 3>&1 1>&2

usage() {
  echo "usage: make-review-copy.sh <repo> <base> <head> <change.md> [excluded path ...]"
  echo "prints the review folder: tree/ (git repo with commits pr-base and pr-head only), change.diff, CHANGE.md, READ-TOKEN"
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

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1 GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CEILING_DIRECTORIES
unset GIT_CONFIG_PARAMETERS
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.precomposeunicode GIT_CONFIG_VALUE_0=false

resolved() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s' "$1"; }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
memory_home=$(cd "${MEM_HOME:-$HOME/src/memory}" 2>/dev/null && pwd -P || true)
memory_paths=(ledger pages sealed agents ASKS.md INDEX.md START_HERE.md docs/fleet-backlog.md)
empty_tree=$(git hash-object -t tree /dev/null)

parent=$(cd "${TMPDIR:-/tmp}" && pwd -P)
for shared in ${memory_home:+"$memory_home"} "$(resolved "$HOME/src")" "$(resolved "$HOME/.pi")" "$HOME/src" "$HOME/.pi"; do
  case "$(lower "$parent/")" in
    "$(lower "$shared")"/*) fail "refusing review folder inside a shared tree: $parent" ;;
  esac
done
case "$(lower "/$parent/")" in
  */src/* | */.pi/* | */memory/* | */.worktrees/*) fail "refusing review folder inside a shared tree: $parent has a part named src, .pi, memory or .worktrees, which the loop refuses; set TMPDIR to another folder" ;;
esac

top=$(git -C "$repo" rev-parse --show-toplevel 2>/dev/null) || fail "$repo is not a git repository"
common=$(cd "$(git -C "$top" rev-parse --path-format=absolute --git-common-dir)" && pwd -P)
head_sha=$(git -C "$top" rev-parse --verify --quiet "$head^{commit}") || fail "no commit $head in $top"
base_tip=$(git -C "$top" rev-parse --verify --quiet "$base^{commit}") || fail "no commit $base in $top"

look() { git -C "$top" "$@"; }

if ! base_sha=$(look merge-base "$base_tip" "$head_sha"); then
  [ "$(look rev-parse --is-shallow-repository)" != true ] || fail "$base and $head share no history in this shallow clone: fetch more history (git -C $top fetch --deepen=<n>) until they connect"
  fail "$base and $head share no history"
fi
[ "$base_sha" != "$head_sha" ] || fail "base already contains head, so the change is empty"

holds_memory() {
  [ -n "$memory_home" ] && [ "$common" = "$memory_home/.git" ] && return 0
  local p
  for p in ledger ASKS.md; do
    look cat-file -e "$head_sha:$p" 2>/dev/null && return 0
    look cat-file -e "$base_sha:$p" 2>/dev/null && return 0
  done
  return 1
}

files_of() { look diff-tree -r "$@"; }

for p in "$@"; do
  [ -n "$(files_of --name-only "$empty_tree" "$base_sha" -- "$p")$(files_of --name-only "$empty_tree" "$head_sha" -- "$p")" ] ||
    fail "excluded path $p matches nothing in base or head; check its spelling"
done
excluded=("$@")
holds_memory && excluded+=("${memory_paths[@]}")
pathspec=(.)
for p in ${excluded[@]+"${excluded[@]}"}; do pathspec+=(":(exclude)$p"); done

for sha in "$base_sha" "$head_sha"; do
  files_of --raw "$empty_tree" "$sha" -- "${pathspec[@]}" | awk '$2 == "160000" { found = 1 } END { exit !found }' &&
    fail "$sha holds a submodule entry, which the review copy cannot hold; exclude its path"
done
look diff-tree -r --quiet "$base_sha" "$head_sha" -- "${pathspec[@]}" &&
  fail "the change is empty once ${excluded[*]:-nothing} is left out"

source_git=$(cd "$(mktemp -d "$parent/saturation-source.XXXXXX")" && pwd -P)
git init -q --bare --template= "$source_git"
mkdir -p "$source_git/objects/info"
echo "$common/objects" >"$source_git/objects/info/alternates"
src() { git --git-dir="$source_git" "$@"; }

filtered_tree() {
  local index="$source_git/filtered.index"
  rm -f "$index"
  files_of -z --raw "$empty_tree" "$1" -- "${pathspec[@]}" |
    perl -0 -ne 'chomp; if ($. % 2) { (undef, $m, undef, $s) = split / / } else { print "$m $s\t$_\0" }' |
    GIT_INDEX_FILE="$index" src update-index -z --index-info
  GIT_INDEX_FILE="$index" src write-tree
}

out=$(cd "$(mktemp -d "$parent/saturation-review.XXXXXX")" && pwd -P)
finished=0
report_unfinished() { [ "$finished" = 1 ] || echo "make-review-copy: failed; the unfinished folder $out is not a review copy"; }
trap report_unfinished EXIT

tree="$out/tree"
mkdir -p "$tree"
export GIT_AUTHOR_NAME=review GIT_AUTHOR_EMAIL=review@localhost GIT_COMMITTER_NAME=review GIT_COMMITTER_EMAIL=review@localhost
export GIT_AUTHOR_DATE=2000-01-01T00:00:00Z GIT_COMMITTER_DATE=2000-01-01T00:00:00Z

clash() {
  local pairs
  pairs=$(files_of -z --name-only "$empty_tree" "$1" -- "${pathspec[@]}" | perl -0 -Mfeature=fc -MEncode -MUnicode::Normalize -ne '
    chomp; my @part = split m{/}, $_, -1;
    for my $i (0 .. $#part) {
      my $raw = join "/", @part[0 .. $i];
      $g{ encode("UTF-8", NFD(fc(NFD(decode("UTF-8", $raw))))) }{$raw} = 1;
    }
    END {
      my @c = grep { keys %$_ > 1 } map { $g{$_} } sort keys %g;
      print join("  ", sort keys %$_), "\n" for @c[0 .. ($#c < 19 ? $#c : 19)];
      print "... and ", @c - 20, " more\n" if @c > 20;
    }')
  if [ -z "$pairs" ]; then
    echo "make-review-copy: the copy of $2 ($1) differs from the commit. Paths in only one of them (< commit, > copy):" >&2
    diff <(files_of --name-only "$empty_tree" "$1" -- "${pathspec[@]}" | LC_ALL=C sort) <(git -C "$tree" ls-files | LC_ALL=C sort) | grep "^[<>]" | head -20 >&2 || true
    fail "no two paths fold to the same name here, so this is a clash the script does not recognise or a mode or content difference; exclude a path listed above if it clashes with another one, or make the copy on a case-sensitive volume, and report it with the repo and both commits"
  fi
  echo "make-review-copy: the copy of $2 ($1) differs from the commit: these paths (two spaces between names) differ only in letter case or Unicode form and cannot sit side by side in a macOS folder:" >&2
  printf '%s\n' "$pairs" >&2
  fail "pass one name of each clashing group as an excluded path, exactly as printed above, or make the copy on a case-sensitive volume"
}

snapshot() {
  git -C "$tree" read-tree --empty
  git -C "$tree" clean -ffdxq
  if ! src diff-tree -r --quiet "$empty_tree" "$1" -- "${pathspec[@]}"; then
    GIT_INDEX_FILE="$source_git/checkout.index" src --attr-source="$empty_tree" --work-tree="$tree" checkout -q --no-recurse-submodules "$1" -- "${pathspec[@]}"
    rm -f "$source_git/checkout.index"
  fi
  git -C "$tree" add -A -f
  git -C "$tree" commit -q --allow-empty --no-verify --no-gpg-sign -m "$2"
  [ "$(git -C "$tree" rev-parse "HEAD^{tree}")" = "$(filtered_tree "$1")" ] || clash "$1" "$2"
}

git -C "$tree" init -q --template= -b review
mkdir -p "$tree/.git/info"
printf '* !text !eol !ident !filter !working-tree-encoding !diff !merge\n' >"$tree/.git/info/attributes"
snapshot "$base_sha" base
snapshot "$head_sha" head
git -C "$tree" tag pr-base HEAD~1
git -C "$tree" tag pr-head HEAD

src diff-tree -r -p -M "$base_sha" "$head_sha" -- "${pathspec[@]}" >"$out/change.diff"
cp "$change" "$out/CHANGE.md"
od -An -N8 -tx1 /dev/urandom | tr -d ' \n' >"$out/READ-TOKEN"
finished=1
echo "$out" >&3
