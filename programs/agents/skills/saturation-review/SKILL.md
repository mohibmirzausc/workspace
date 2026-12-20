---
name: saturation-review
description: Use when running the saturation review pilot - reviewers that each loop on a change until K rounds in a row bring no new critical or major finding, sandboxed with no shared memory, no network and no history after the change. Pilot only; not yet the default review loop.
---

# Saturation review (pilot)

Each reviewer reviews the same change again and again. Each round it sees only its own earlier findings and must
not report them again. A round with no new `critical` or `major` finding is quiet. A reviewer stops after
`quietRoundsToStop` quiet rounds in a row (default 2), after `maxMissingInARow` rounds with no usable result
(default 3), or at `maxRounds` (default 20). A missing, failed or blocked round leaves the quiet streak unchanged.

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

For the memory repo it leaves out `ledger`, `pages`, `sealed`, `agents`, `ASKS.md`, `INDEX.md` and `START_HERE.md`.
Name other paths to leave out after `<change.md>`.

## 2. Run the loop

```js
subagent({
  workflow: "/Users/<you>/.pi/agent/skills/saturation-review/saturation-loop.js",
  args: { reviewFolder: "<folder from step 1>", reviewers: [{ name: "deep" }], quietRoundsToStop: 2 },
});
```

The workflow path must be absolute: pi-subagents does not expand `~`. Each reviewer is `{ name, model?, focus? }`. Every round is one `saturation-reviewer` child (see
`programs/agents/pi-subagents/saturation-reviewer.md`) with the review folder as its cwd. Its bash runs in the
isolated probe sandbox (`~/src/memory/src/probe/extension-isolated.ts`): it reads only its cwd, the system and the
toolchains, writes only a scratch folder, has no network, no `MEM_*` variables and no intercom.

pi-subagents allows 64 child launches per workflow, so keep `reviewers × maxRounds` at or under 64.

## 3. Read the result

The workflow returns, per reviewer: `stop` (`saturated`, `failing` or `cap`), `rounds`, `firstQuietRound`,
`highAfterFirstQuiet` (the ids of high findings that came after the first quiet round), `perRound` (kind, new
findings, new high findings, streak and run id of each round) and all `findings` with the round that found them.

A finding is only a claim. Check each high finding with a probe or a fresh-context reviewer before you count it.
