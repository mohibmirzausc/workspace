---
name: saturation-review
description: Use when running the saturation review pilot - reviewers that each loop on a change until K rounds in a row bring no new critical or major finding, sandboxed with no shared memory, no network and no history after the change. Pilot only; not yet the default review loop.
---

# Saturation review (pilot)

Each reviewer reviews the same change again and again. Each round it sees only its own earlier findings and must
not report them again. A round with no new `critical` or `major` finding is quiet. A reviewer stops after
`quietRoundsToStop` quiet rounds in a row (K), after `maxMissingInARow` rounds with no usable result (default 3), or
at `maxRounds`. A missing, failed or blocked round leaves the quiet streak unchanged.

You choose K and `maxRounds` for each run, and say why in `reason`. There is no default: the loop refuses to start
without them. The pilot measures how well these choices work; until it reports, use these starting points:

| Situation | K | maxRounds |
|-----------|---|-----------|
| Small, low-risk change (docs, a rename, a few lines) | 1 | 3 |
| Normal change | 2 | 8 |
| Security-sensitive, a sandbox, auth, data loss risk, or a large diff | 3 | 12 |

Raise K for a lens that found a high finding after a quiet round in an earlier run of the same kind of change. Lower
`maxRounds` when tokens matter more than a missed finding. A reviewer may set its own `quietRoundsToStop` and
`maxRounds`, which win over the run's.

## 1. Make a review copy

```bash
~/.pi/agent/skills/saturation-review/make-review-copy.sh <repo> <base> <head> <change.md> [excluded path ...]
```

It prints a new folder made with `mktemp -d`, outside `~/src` and `~/.pi`:

- `tree/`: the code at head, in a git repository with only two commits, tagged `pr-base` and `pr-head`. Nothing
  after head is in it, so a reviewer cannot read a later fix.
- `change.diff`: the diff from the merge base of base and head to head.
- `CHANGE.md`: a copy of `<change.md>`, what the change is for. Write it from the PR title and description only.
  Never put ledger text, memory pages or known later bugs in it.

For the memory repo, or any repo whose base or head holds `ledger/` or `ASKS.md` (so a clone of it too), it leaves
out `ledger`, `pages`, `sealed`, `agents`, `ASKS.md`, `INDEX.md` and `START_HERE.md`. Name other paths to leave out
after `<change.md>`. `tree/` is head exactly: `.gitattributes` and `.gitignore` do not change it.

It refuses, with exit 1 and a message, when base already contains head (the change would be empty) and when
`$TMPDIR` is inside `~/src`, `~/.pi` or the memory folder (in any letter case).

## 2. Run the loop

```js
subagent({
  workflow: "/Users/<you>/.pi/agent/skills/saturation-review/saturation-loop.js",
  args: {
    reviewFolder: "<folder from step 1>",
    quietRoundsToStop: 2,
    maxRounds: 8,
    reason: "normal change: 300 lines in one module, no security surface",
  },
});
```

With no `reviewers`, four reviewers run, one per lens, each in its own loop:

- `logic`: logic and completeness against CHANGE.md, edges, missing tests for core behaviour;
- `security`: injection, path tricks, secrets, unsafe defaults, sandbox escapes, trust boundaries;
- `bugs`: a free bug hunt anywhere in the changed code;
- `agent-use`: how easily an AI agent uses the change: names, docs, error messages, silent failures.

To pick lenses or add your own, pass `reviewers: [{ name, lens?, focus?, model?, quietRoundsToStop?, maxRounds? }]`.
`focus` is free text and wins over `lens`; a reviewer with neither reviews the overall integrity of the change.

The workflow path must be absolute: pi-subagents does not expand `~`. Every round is one `saturation-reviewer` child (see
`programs/agents/pi-subagents/saturation-reviewer.md`) with the review folder as its cwd. Its bash runs in the
isolated probe sandbox (`~/src/memory/src/probe/extension-isolated.ts`): it reads only its cwd, the system and the
toolchains, writes only a scratch folder, has no network, no `MEM_*` variables and no intercom.

pi-subagents starts at most 64 children per workflow, so the loop refuses to start when the reviewers' `maxRounds`
add up to more than 64 (four lenses: at most 16 each).

## 3. Read the result

The workflow returns `reason` and, per reviewer: `lens`, `quietRoundsToStop`, `maxRounds`, `stop` (`saturated`, `failing` or `cap`), `rounds`, `firstQuietRound`,
`highAfterFirstQuiet` (the ids of high findings that came after the first quiet round), `perRound` (kind, new
findings, new high findings, streak and run id of each round) and all `findings` with the round that found them.

A finding is only a claim. Check each high finding with a probe or a fresh-context reviewer before you count it.
