---
name: saturation-review
description: Use when running the saturation review pilot (Pi only, needs pi-subagents) - reviewers that each loop on a change until K rounds in a row bring no new critical or major finding, sandboxed with no shared memory, no network and no history after the change. Pilot only; not yet the default review loop.
---

# Saturation review (pilot)

Each reviewer reviews the same change again and again. Each round it sees only its own earlier findings and must
not report them again. A **high** finding is one with severity `critical` or `major`. A round with no new high
finding is **quiet**. A reviewer stops after `quietRoundsToStop` quiet rounds in a row (K), after
`maxMissingInARow` rounds in a row with no usable result (default 3), or at `maxRounds`. A missing, failed or blocked
round leaves the quiet streak unchanged.

This needs Pi with pi-subagents: Claude Code cannot run it.

## Before you start

Check all of these. If one fails, no reviewer can read the change: each round is `missing`, and the result says
`failing` (or `cap` with only `missing` rounds when `maxRounds` is below `maxMissingInARow`):

```bash
test -f ~/src/memory/src/probe/extension-isolated.ts
test -f ~/.pi/agent/agents/saturation-reviewer.md
test -x ~/.pi/agent/skills/saturation-review/make-review-copy.sh
command -v nono
```

- `extension-isolated.ts` comes from memory PR #96 (merged as 599a0d99). Pull `~/src/memory` if it is missing.
- The agent and the skill reach `~/.pi/agent` only through home-manager: run `homeswitch` (or `install.sh`) after the
  workspace PR that changed them merges.

The reviewer agent lists only the isolated sandbox in `extensions:`, so pi-subagents loads no other extension in its
children: no memory tools, no memory guidance, no intercom, no guardrails (pi-subagents `docs/agents.md`, the
`extensions` field). If the memory extension loads anyway, the isolated sandbox turns bash off, and the round is
`missing`.

`memory-block.test.ts` proves the block on this machine: it loads the real `extension-isolated.ts` with a fake Pi API
and runs each way in through nono. Each one fails: `cat`, `head`, `rg`, `grep -r`, `find`, `ls`, python and node on
the ledger, pages, sealed docs, evidence, `INDEX.md`, `START_HERE.md`, `ASKS.md`, working memories and memory
worktrees; `git` on the memory repo or a source repo; a symlink in the review folder; `~/src`, `~/.pi`, pi-subagents
state, `/tmp` and `$TMPDIR`; the `mem` CLI; `gh`, `curl` and git over https; Pi's own file, memory and messaging
tools. `MEM_*` variables are gone from the environment, and bash is off when a `mem_*` tool is loaded. Its control
shows the reviewer can still read its review folder, run `rg` and write its scratch folder. Run it after a change to
`~/src/memory/src/probe/` or to nono:

```bash
perl -e 'alarm 600; exec @ARGV' node --test ~/.pi/agent/skills/saturation-review/memory-block.test.ts
```

It plants canaries in `/tmp` and `$TMPDIR` and leaves them.

## 1. Write CHANGE.md

Write it before you make the copy. It says what the change is for and nothing else. Take the intent and scope from
the PR title and description, and leave out:

- earlier reviews, review rounds and fixes for findings ("fixes from the first review");
- known bugs, later fixes, later commits, follow-up PRs;
- ledger text, memory pages, ASKS.md and anything a reviewer could use as an answer key.

Example:

```markdown
# Add a retry to the upload client

Uploads that fail with a 5xx now retry up to 3 times with backoff. Other errors fail at once as before.
Scope: src/upload/client.ts and its tests.
```

## 2. Make a review copy

```bash
~/.pi/agent/skills/saturation-review/make-review-copy.sh <repo> <base> <head> <change.md> [excluded path ...]
```

It prints one line: a new folder made with `mktemp -d`, outside `~/src` and `~/.pi`. Messages go to stderr.

- `tree/`: the code at head, in a git repository with only two commits, tagged `pr-base` and `pr-head`. Nothing
  after head is in it, so a reviewer cannot read a later fix. `tree/` is head exactly (the script checks the tree ids): the source
  repo's config, `info/attributes`, `.gitattributes`, filters, LFS and hooks do not change it, and the caller's git
  config does not either.
- `change.diff`: the diff from the merge base of base and head to head.
- `CHANGE.md`: a copy of `<change.md>`.
- `READ-TOKEN`: 16 random hex digits. Pass them to the loop as `readToken`. A reviewer must read the file and return
  the token, so a round in which the reviewer could not read the review folder never counts as quiet.

For the memory repo, or any repo whose base or head holds `ledger/` or `ASKS.md` (so a clone of it too), it leaves
out `ledger`, `pages`, `sealed`, `agents`, `ASKS.md`, `INDEX.md`, `START_HERE.md` and `docs/fleet-backlog.md`. Name
other paths to leave out after `<change.md>`.

It refuses, with exit 1 and a message, when:

- base already contains head, or the change is empty once the excluded paths are left out;
- `<repo>` is not a git repository, or base and head share no history;
- an excluded path you named matches nothing in base or head (a typo would leave the path in);
- base or head holds a submodule entry;
- the copy's tree would differ from the commit's, for example because two paths differ only in letter case or
  Unicode form and cannot sit side by side in a macOS folder;
- `$TMPDIR` is inside `~/src`, `~/.pi` or the memory folder, or has a part named `src`, `.pi`, `memory` or
  `.worktrees` (in any letter case), which the loop would refuse;
- base and head share no history in a shallow clone: fetch more history first.

When the copy differs from a commit, the script lists the paths that are in only one of them. Pass one name of each
clashing pair as an excluded path, or make the copy on a case-sensitive volume.

Symlinks are copied as they are in the commit, also when they point outside the tree. The reviewer sandbox refuses
reads through them (`memory-block.test.ts` checks a symlink to the memory folder).

The folder stays after the run, and so does a small `saturation-source.XXXXXX` folder next to it (it holds only a
link to the source repo's objects). Both are in the system temp folder, which macOS clears; delete them yourself only
if you must.

## 3. Choose the model, K and maxRounds

You choose all three for each run and say why in `reason`. There is no default: the loop refuses to start without
them.

### The model

`model` is the reviewers' model as `provider/id`, with an optional thinking level after a colon
(`anthropic/claude-sonnet-5-5`, `anthropic/claude-haiku-5-5:low`). The id may hold `/` and `:` itself
(`openrouter/meta-llama/llama-3:free`). Every round
of every reviewer is one child on this model, so the model sets most of the run's cost. Without `model`, the children
would run on your own session's model, which is often the most expensive one; the loop refuses that.

- Start with a cheaper model than your own, such as `anthropic/claude-sonnet-5-5`.
- Use a small model, such as `anthropic/claude-haiku-5-5`, for a small, low-risk change or a narrow `focus`.
- Use the most capable model only when you can say why in `reason`, for example a sandbox or auth change.

A reviewer may set its own `model`, which wins over the run's: for example a capable model for `security` and a
small one for `agent-use`. When every reviewer has its own `model`, the run's `model` is optional.

The reviewer agent sets `thinking: high`. A bare `provider/id` keeps it; a suffix such as `:low` or `:medium` replaces
it (pi-subagents: the suffix overrides the agent's thinking default). Lower thinking costs less.

Check the model before you start: the loop checks only the form of the id. An unknown id fails when each child
starts, so every reviewer ends `failing` after `maxMissingInARow` rounds:

```bash
pi --list-models | grep -w '<id without the provider>'
```

### K and maxRounds

The pilot measures how well these choices work; until it reports, use these starting points:

| Situation | K | maxRounds |
|-----------|---|-----------|
| Small, low-risk change (docs, a rename, a few lines) | 1 | 3 |
| Normal change | 2 | 8 |
| Security-sensitive, a sandbox, auth, data loss risk, or a large diff | 3 | 12 |

Raise K for a lens that found a high finding after a quiet round in an earlier run of the same kind of change. Lower
`maxRounds` when tokens matter more than a missed finding. A reviewer may set its own `quietRoundsToStop` and
`maxRounds`, which win over the run's.

pi-subagents starts at most 64 children per workflow, so the loop refuses to start when the reviewers' `maxRounds`
add up to more than 64 (four lenses: at most 16 each).

## 4. Run the loop

```js
subagent({
  workflow: "/Users/<you>/.pi/agent/skills/saturation-review/saturation-loop.js",
  async: true,
  args: {
    reviewFolder: "<the folder make-review-copy.sh printed>",
    readToken: "<the content of READ-TOKEN in that folder>",
    model: "anthropic/claude-sonnet-5-5",
    quietRoundsToStop: 2,
    maxRounds: 8,
    reason: "normal change: 300 lines in one module, no security surface; Sonnet is enough for it",
  },
});
```

- The workflow path must be absolute: pi-subagents does not expand `~`.
- `reviewFolder` must be the exact folder the copy script printed (`…/saturation-review.XXXXXX`). The loop refuses
  any other folder, because it becomes every reviewer's readable working folder.
- Use `async: true`. A run can take dozens of reviewer rounds, one after another per reviewer. pi-subagents wakes
  you when the workflow ends. Its completion message holds the return value (cut short when long) and names the run
  folder ("Retention-managed async directory"); `status.json` in that folder holds the whole value under
  `workflow.value`.

With no `reviewers`, four reviewers run, one per lens, each in its own loop:

- `logic`: logic and completeness against CHANGE.md, edges, missing tests for core behaviour;
- `security`: injection, path tricks, secrets, unsafe defaults, sandbox escapes, trust boundaries;
- `bugs`: a free bug hunt anywhere in the changed code;
- `agent-use`: how easily an AI agent uses the change: names, docs, error messages, silent failures.

To pick lenses or add your own, pass a non-empty
`reviewers: [{ name, lens?, focus?, model?, quietRoundsToStop?, maxRounds? }]`. `focus` is free text and wins over
`lens`; a reviewer with neither reviews the overall integrity of the change.

Every round is one `saturation-reviewer` child (`programs/agents/pi-subagents/saturation-reviewer.md`) with the
review folder as its cwd. Its bash runs in the isolated probe sandbox: it reads only its cwd, the system and the
toolchains, writes only a scratch folder, and has no network and no `MEM_*` variables.

## 5. Read the result

```text
{
  reason,                      why you chose the model, K and maxRounds
  reviewFolder,
  reviewers: [{
    reviewer, lens, model, quietRoundsToStop, maxRounds,
    stop,                      "saturated" | "failing" | "cap"
    rounds,                    rounds run
    missingRounds,             rounds with no usable result, in a row or not
    firstQuietRound,           null if no round was quiet
    highAfterFirstQuiet,       ids of high findings found after the first quiet round
    perRound: [{ round, kind, newFindings, newHigh, streakAfter, runId, failure, discarded? }],
    findings: [{ id, round, title, severity, location, issue, evidence, suggestedFix? }]
  }]
}
```

- `stop: "saturated"`: K quiet rounds in a row. This is the normal end.
- `stop: "failing"`: the reviewer had `maxMissingInARow` unusable rounds in a row. **Its review is unfinished: do not
  report the change as clean.** Keep the findings of its usable rounds, read `perRound[].failure` for each `missing`
  round, fix the cause and run again.
- `stop: "cap"`: the reviewer reached `maxRounds` before K quiet rounds in a row. Treat the review as unfinished. If
  `missingRounds` is above 0, fix those rounds' `failure` first; if not, the reviewer was still finding high issues,
  or reported one again in new words.
- `kind` is `quiet`, `productive` (at least one new high finding) or `missing` (no usable result: the child failed,
  was blocked, or gave no structured output). `failure` says why, for `missing` rounds only.
- A round with the wrong `readToken` is `missing`, and its findings are kept aside in `discarded`, not counted. If every
  reviewer fails this way, the `readToken` you passed is probably wrong: compare it with `<reviewFolder>/READ-TOKEN`.

The four lenses look at the same change, so their findings overlap. Merge duplicates before you count or report
them.

A finding is only a claim. Check each high finding with a probe or a fresh-context reviewer before you count it.
