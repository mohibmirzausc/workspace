---
name: saturation-review
description: Use when running the saturation review pilot (Pi only, needs pi-subagents) - reviewers that each loop on a change until K rounds in a row bring no new critical or major finding, sandboxed with no shared memory, no network and no history after the change. Pilot only; not yet the default review loop.
---

# Saturation review (pilot)

Each reviewer reviews the same change again and again. Each round it sees only its own earlier findings and must
not report them again. A **high** finding is one with severity `critical` or `major`. A round with no new high
finding is **quiet** (with `countFrom: "minor"`, a round is quiet only when it has no new `minor` finding either).
A reviewer stops after `quietRoundsToStop` quiet rounds in a row (K), after `maxMissingInARow` rounds in a row with
no usable result (default 3), or at `maxRounds`. A missing, failed or blocked round leaves the quiet streak
unchanged.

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
and runs each way in through nono. Each one fails, and its error must come from the sandbox (not from nono failing
to start) and name the refused path:
- `cat`, `head`, python and node on a ledger file, `INDEX.md`, `START_HERE.md`, `ASKS.md`, the saturation working
  memory and a page;
- `ls`, `rg`, `grep -r` and `find` on the ledger, pages, sealed docs, evidence and memory worktrees;
- `git` on the memory repo (also with `--git-dir`) and on a source repo, each shown to work outside the sandbox;
- a file symlink and a folder symlink in the review folder that point into memory;
- `~/src`, `~/.pi`, `~/.pi/agent/sessions`, pi-subagents state, `/tmp` and `$TMPDIR`, with planted canaries;
- the `mem` CLI by name and by path (refused by the policy), and through a name or path the policy cannot see
  (fails inside the sandbox);
- `gh` (refused); `curl` and git over https (cannot connect, checked only when the machine itself can reach
  github.com);
- Pi's own file, memory and messaging tools.

`MEM_*` variables and `~/.pi` or memory PATH entries are gone from the environment, and bash is off when a `mem_*`
tool is loaded. Its controls show that `cat`, `head`, `rg`, `grep -r`, `ls`, `find`, `git`, python and node work on
the review folder, and that the scratch folder is writable. Run it after a change to `~/src/memory/src/probe/` or to
nono:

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
  the token, so a round in which the reviewer could not read the review folder never counts as quiet. Each task tells
  the reviewer to read it, and the output schema refuses a `reviewed` result without 16 hex digits, so a reviewer that
  skipped it is told to read it before its result is taken. (In pilot batch 1, before this, reviewers often skipped
  it after round 1.)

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

When the copy differs from a commit, the script lists each group of paths or folders that fold to the same name
(letter case, including `ß`/`SS` and `σ`/`ς`, or Unicode form), exactly as stored, two spaces between names, at most 20
groups. Pass one name of each group as an excluded path, or make the copy on a case-sensitive volume. If it finds no
group, it lists the paths in only one of the two and asks for a report. A name that is not valid UTF-8 cannot be
checked out on APFS at all: git says "Illegal byte sequence".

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
it (pi-subagents: the suffix overrides the agent's thinking default). Lower thinking costs less. The loop refuses a
letters-only suffix within two edits of a level, or a shortened level (`:hgih`, `:medim`, `:med`), and names the
nearest level.

Check the model before you start: the loop checks only the form of the id. An unknown id fails when each child
starts, so every reviewer ends `failing` after `maxMissingInARow` rounds. Drop any `:level` suffix and look for the
exact provider and id (one line means it exists):

```bash
pi --list-models | awk '$1 == "anthropic" && $2 == "claude-sonnet-5-5"'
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

### What counts as quiet, and the severity rule (pilot options)

- `countFrom`: the lowest severity that makes a round not quiet. `"major"` (the default) counts `critical` and
  `major`; `"minor"` also counts `minor`. Use `"minor"` when the reviewers' model rates real bugs `minor` (batch 1 of
  the pilot: Sonnet 5.5 did, 6 times out of 7), at the cost of more rounds: most reviewers then run to `maxRounds`.
- `severityRule: true` adds a fixed severity rule to each task, which replaces the reviewer agent's own: `major` is
  any wrong behaviour the change adds or makes more likely, however rare; weak tests, docs and names are `minor`.
- Both can be set for the run or for each reviewer, and the result shows them for each reviewer.

pi-subagents starts at most 64 children per workflow, so the loop refuses to start when the reviewers' `maxRounds`
add up to more than 64 (four lenses: at most 16 each).

## 4. Run the loop

Call it inside a `codemode` script (with codemode on, `subagent_workflow` is not a tool of its own):

```js
return await tools.subagent_workflow({
  file: "/Users/<you>/.pi/agent/skills/saturation-review/saturation-loop.js",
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
- Before pi-subagents 0.91 this was `subagent({ workflow: "<path>", … })`; 0.91 refuses that shape.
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
`reviewers: [{ name, lens?, focus?, model?, quietRoundsToStop?, maxRounds?, countFrom?, severityRule? }]`.
`focus` is free text and wins over `lens`; a reviewer with neither reviews the overall integrity of the change.

Every round is one `saturation-reviewer` child (`programs/agents/pi-subagents/saturation-reviewer.md`) with the
review folder as its cwd. Its bash runs in the isolated probe sandbox: it reads only its cwd, the system and the
toolchains, writes only a scratch folder, and has no network and no `MEM_*` variables.

## 5. Read the result

```text
{
  reason,                      why you chose the model, K and maxRounds
  reviewFolder,
  reviewers: [{
    reviewer, lens, model, quietRoundsToStop, maxRounds, countFrom, severityRule,
    stop,                      "saturated" | "failing" | "cap"
    rounds,                    rounds run
    missingRounds,             rounds with no usable result, in a row or not
    firstQuietRound,           null if no round was quiet
    highAfterFirstQuiet,       ids of high findings found after the first quiet round
    countedAfterFirstQuiet,    ids of findings at or above countFrom found after the first quiet round
    minorAfterFirstQuiet,      ids of minor or higher findings found after the first quiet round
    perRound: [{ round, kind, newFindings, newHigh, newCounted, streakAfter, runId, failure, discarded? }],
    findings: [{ id, round, title, severity, location, issue, evidence, suggestedFix? }]
  }]
}
```

- `stop: "saturated"`: K quiet rounds in a row. This is the normal end.
- `stop: "failing"`: the reviewer had `maxMissingInARow` unusable rounds in a row. **Its review is unfinished: do not
  report the change as clean.** Keep the findings of its usable rounds, read `perRound[].failure` for each `missing`
  round, fix the cause and run again.
- `stop: "cap"`: the reviewer reached `maxRounds` before K quiet rounds in a row. Treat the review as unfinished. If
  `missingRounds` is above 0, fix those rounds' `failure` first; if not, the reviewer was still finding issues
  at or above `countFrom`, or reported one again in new words.
- `kind` is `quiet`, `productive` (at least one new finding at or above `countFrom`; `newHigh` can be 0 when
  `countFrom` is `"minor"`) or `missing` (no usable result: the child failed,
  was blocked, or gave no structured output). `failure` says why, for `missing` rounds only.
- A round with the wrong `readToken` is `missing`, and its findings are kept aside in `discarded`, not counted. If every
  reviewer fails this way, the `readToken` you passed is probably wrong: compare it with `<reviewFolder>/READ-TOKEN`.

`countedAfterFirstQuiet` is the yield of the extra rounds under the run's own quiet rule. `minorAfterFirstQuiet`
shows what a `"major"` run's later rounds found below its rule, at no extra cost. Both start at the run's own first
quiet round, which comes later under `"minor"`. To compare runs with different `countFrom` or `severityRule`, use the
same `maxRounds` and compare `findings` and `perRound` (distinct real findings, rounds, stops), not these lists or
severity counts.

The four lenses look at the same change, so their findings overlap. Merge duplicates before you count or report
them.

A finding is only a claim. Check each high finding with a probe or a fresh-context reviewer before you count it.
