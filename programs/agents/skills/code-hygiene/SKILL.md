---
name: code-hygiene
description: Use when writing or reviewing code, before opening a PR, when asked to check for copy-paste or duplicated code, or when a review finds a mistake that could come back. Runs the `code-hygiene` command, which uses jscpd (finds duplicated code), ast-grep (structural search and project rules) and qlty smells (complexity notes), explains how to read their output, and how to turn a review finding into a permanent ast-grep rule.
---

# Code hygiene: jscpd and ast-grep

Two deterministic tools are on PATH (installed by `home.nix`). They answer different questions:

| Tool | Question | Needs a rule from you |
|---|---|---|
| `jscpd` | Which blocks of code are copies of each other? | No. It discovers copies. |
| `ast-grep` | Where does this code pattern occur? Is this project rule broken? | Yes. You write the pattern. |
| qlty smells (inside `code-hygiene` only) | Which functions are hard to read? Which copies were renamed? | No. Notes only, never a failure. |

jscpd finds a problem nobody told it about. After you fix it, an ast-grep rule stops it from coming back.

## Before you open a PR

Run `code-hygiene --base` in the repo (or `--staged` before a commit). It compares with the repo's `base` in
`.code-hygiene.json`, else `origin/main`; when the repo's work branch is another one, pass it: `--base origin/<branch>`. It checks only the lines your
change adds, against two layers of rules:

- **global** rules in `~/src/workspace/programs/agents/code-hygiene/` (true in any project);
- **repo** rules, if the repo has an `sgconfig.yml` (rules) or a `.jscpd.json` (copy settings); each works alone.

It also reports any added lines that copy existing code, with both places, and every comment your change adds
(`no-new-comments`). The comment check covers every added line in every file, tests and `.tsx` included, because
the team rule bans comments in all code. `--base` includes untracked files.
`--staged` refuses files that also have unstaged edits: stage them, or use `--base`.

The last line of the text report is always the verdict (`--json` has none), for example `code-hygiene: pass (0 findings; notes: 27 copies, 445 smells)`
or `code-hygiene: FAIL (288 findings: 282 no-new-comments, 6 duplicate)`. The text prints other findings before new
comments, and only the first 50 new comments; `--json` lists all. The note before the verdict says which files each
check read, which it skipped by design (tests, for example), and which files no check read. A file that no check
read was not checked: do not report it as clean.
To check, run it once and read the exit code or that line; do not run it again just to filter the output. Full
mode prints only the 10 largest copies and smells; `code-hygiene --json` has all of them in `details`. With
`--base` or `--staged`, copies are findings: `--json` lists them in `findings` (id `duplicate`, with `other`), and
`details.copies` is empty. The weaker smells that the text hides are in no `--json` field unless you add
`--all-smells`.

- Exit 0: no findings. Notes (`note:` lines) may still be printed; they are not failures.
- Exit 1: findings. Fix them. Findings are only on lines your change adds; old code is not yours.
- Exit 2: setup error, not a finding. Read the message. If a tool or the script is missing, do not install it
  with npm, npx or brew: ask the user to run `~/src/workspace/install.sh` (or pull `~/src/workspace`), and say in
  your report that code hygiene was not checked. If a repo's configuration is refused (for example
  `customLanguages`), tell the user; do not work around it.

`code-hygiene` with no flag checks the whole repo.

If the repo has its own check (for example `npm run check` in `~/src/memory`), run that too. Do not raise a
threshold, add `ignore` entries (in `.jscpd.json` or `.code-hygiene.json`), delete or weaken a rule, or switch a rule off
in `.code-hygiene.json` to pass: fix the code. `.code-hygiene.json` `ignore` is only for folders that are not
maintained code (records, agent evidence, vendored copies committed on purpose); the repo owner adds it. For each copy: reuse
the existing helper, or move both copies into one shared helper. Two copies that already differ in behaviour are a
finding. Report the difference; do not pick one in silence. A copy of a usual shape (the same columns in many
database tables, the same fields in many types) is still a copy: share it if the language lets you (for example one
object of columns spread into each table). If a finding still looks wrong, tell the user; that is the only way to
mark it, because you may not add an `ignore` entry or switch the check off yourself.

Plain `jscpd` still works for a quick look: `jscpd --silent --min-tokens 30 --max-lines 100000 src`. Nix needs
`--formats-exts nix:nix`. Without `--max-lines`, jscpd skips files over 1000 lines.

## Smells (qlty) are notes

`note: smell: <file>:<start>-<end> [<check>] <message>` marks code that is hard to read: high complexity, deep
nesting, long `&&`/`||` chains, many parameters or returns, or `[similar-code]` (a renamed copy; the note ends with
`= <file>:<lines>` of the other copy). Some of these are hidden by default (see below).

- With `--staged` or `--base`, the smells are on your new lines. Simplify them when that is cheap: split the
  function, return early, name the condition, reuse the other copy. Mention any shown smell you leave in your report.
- Do not refactor old code you did not touch unless the user asks. In full mode, smells are information.
- Nesting, many returns, whole-file complexity and function complexity under 25 are hidden by default (`weaker smells hidden (…; rarely worth acting on; --all-smells shows them)`); you need not mention them. Use
  `--all-smells` only when you are splitting or restructuring a big file, not on every run.
- `note: qlty smells not checked: ...` is not a failure. Hygiene was still checked: do not report it as
  unchecked. (A sandboxed shell whose network is not shown to be blocked, Linux, or an old install can cause it.)
- Never run qlty yourself, and do not install it: it is safe only inside code-hygiene's no-network sandbox. Do
  not add `"smells"` to `disable` to make notes go away.

## Dead Go functions are notes

`note: dead: <file>:<line> <name>` is an unexported Go function that no `main` package and no test reaches.

- With `--staged` or `--base`, it is in a Go file you changed. If your change made it dead (you removed or replaced
  its caller), delete it. If it should run, call it. Old dead functions that were already there stay unless the user
  asks. Mention any you leave.
- In full mode it is information: do not delete old code you did not touch unless the user asks.
- `deadcode not checked: …` is not a failure; hygiene was still checked.

## Shell and Dockerfile lint issues are notes

`note: lint: <file>:<line> [<code>] <message>` is a shellcheck (`SC…`) or hadolint (`DL…`, or `SC…` in a `RUN` line)
issue at warning level or above.

- With `--staged` or `--base`, it is on a line you added: fix it, or say in your report why you leave it.
- In full mode it is information: do not fix old lines you did not touch unless the user asks.
- A repo that disagrees with a check sets it in `.shellcheckrc` or `.hadolint.yaml`; that is the repo owner's
  choice, not a way to make your own notes go away.
- Do not add `# shellcheck disable=…` or `# hadolint ignore=…` to hide a note on a line you added. Fix it, or say
  in your report why you leave it.
- `shellcheck not checked: …` or `hadolint not checked: …` is not a failure; hygiene was still checked.

## Surviving mutants are questions

`code-hygiene --mutants --base` (TypeScript and JavaScript; the repo needs `"mutants": { "test": … }` in
`.code-hygiene.json`) changes the lines you added one small change at a time and notes each change ("mutant")
that no test caught: `note: mutant m1a2b3c4: src/x.ts:42 [ConditionalExpression] \`a > b\` -> \`true\``. It takes
minutes, so run it once before a PR, not after every edit. Answer every mutant it shows, with one of:

- `code-hygiene answer <id> killed`: you wrote a test that fails with the mutant and passes without it.
  code-hygiene runs the tests and Stryker again to check this, and refuses the answer if the mutant survives.
- `code-hygiene answer <id> changed`: the mutant showed redundant or wrong code, and you changed the code.
- `code-hygiene answer <id> not-useful <reason>`: a test for it would not make the suite better. Reasons:
  `equivalent`, `message-text`, `logging`, `timing`, `config`, `cleanup`, `hard-to-reach`, `cosmetic`, `other`.

Rules for the answers:

- A "not-useful" answer with a true reason is as good as a test. Do not write a test only to make a mutant go away.
- A test that kills a mutant must assert the behaviour the code should have, not only what it does now. If the
  current behaviour looks wrong, tell the user (or say so in the PR) instead of locking it in with a test.
- `equivalent` means no test through the code's normal inputs can tell the mutant from the original. Give the
  reason in one line with `--why`; code-hygiene refuses `equivalent` without it.
  - Normal inputs are the documented entry points: CLI arguments, files, environment settings, the output of
    external tools (a fake tool set through a documented setting counts), and the parameters of an exported
    function.
  - The test must see the difference where the program or a caller reads it: a return value, a thrown error, a
    written file, or printed text.
  - Replacing built-ins or mocking library methods does not count. Looking at an object's keys (`in`, key
    lists) does not count unless production code reads them.
  - An exported function that no CLI path calls is still a normal input. A mutant there is `hard-to-reach` at
    most, never `equivalent`, and a direct call is often a one-line test.
- `hard-to-reach` is a cost reason ("a test is possible but too costly"), not a noise reason. Say so honestly; do
  not call a reachable mutant equivalent.
- After 3 tests that fail to kill a mutant, stop and answer `not-useful` with a reason.
- "no test seems to reach these lines" means every mutant on those lines survived: usually a missing test, not a
  weak one.
- A note that the run was over its time budget lists the mutant kinds it did not test. That is expected; do not
  raise `budgetMinutes` to make it go away.
- Never add `// Stryker disable` comments. A repo switches a suppression rule off in `.code-hygiene.json`
  (`"disable"`), which is the repo owner's choice.

## Searching with ast-grep

Use ast-grep instead of `rg` when the shape of the code matters more than the text:

```bash
ast-grep run --lang typescript -p 'process.kill($PID, 0)' src
ast-grep run --lang typescript -p 'const $NAME = ($$$) => { $$$ }' src
ast-grep run --lang go -p 'if err != nil { return $$$ }' .
```

`$X` matches one node, `$$$` matches any number. Formatting, comments and argument bodies do not matter.
`--rewrite '<new code>'` changes every match; show the diff before you keep it.

## Turning a review finding into a rule

When a review finds a mistake that a pattern can catch (a banned call, a helper that must be imported, not
copied), make it permanent. A rule about one repo goes in that repo (`sgconfig.yml`, `lint/`); a rule that is true
in any project goes in the global layer (`~/src/workspace/programs/agents/code-hygiene/`, see its README, through a
workspace PR):

1. Add `lint/rules/<id>.yml` with `id`, `language`, `severity: error`, a `message` that says what to do
   instead, and the `rule`.
2. Add `lint/tests/<id>-test.yml` with at least one `valid` and one `invalid` example (block scalars, `- |`).
3. Run `ast-grep test --skip-snapshot-tests` and `ast-grep scan`. Break the rule on purpose once and check that
   the test fails, so you know the rule really matches.
4. A rule must have zero hits when it lands. Fix existing hits in the same PR, or in a cleanup PR first.

## Limits

- jscpd finds exact and renamed copies, not code that does the same thing in a different way.
- The global copy check covers TypeScript, JavaScript (also TSX and JSX), Python, Go, shell, Nix, Rust, Java, Kotlin
  and Elixir. In Rust, an item under `#[cfg(test)]` (also `all(test, …)` and `any(test, feature = "…")`) counts as test code: a copy between two test modules is not
  reported, but a copy from test code into normal code is.
- Plain jscpd output ends with advertising lines; ignore them. `code-hygiene` hides them.
- The copy and smell checks skip tests, fixtures, `.worktrees/` and git-ignored files, but not other dot folders.
  The comment check and the rules do not skip tests. A repo that
  keeps reference copies (for example under `.planning/`) needs an `ignore` entry in its `.code-hygiene.json` (it
  skips rules, copies and smells), added by the repo owner.
- The global rules catch the usual ways to write a call, not every one (a namespace import such as `cp.exec` gets
  past them). The ast-grep rules check `.ts` and `.js` files, not `.tsx`. The comment check is not an ast-grep
  rule and covers every file.
- ast-grep from Nix may be older than the npm version a repo pins; rules that use only `pattern`, `kind`,
  `has`, `any`, `all` and `constraints` work in both.
