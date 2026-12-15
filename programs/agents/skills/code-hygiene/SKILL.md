---
name: code-hygiene
description: Use when writing or reviewing code, before opening a PR, or when a review finds a mistake that could come back. Runs jscpd (finds duplicated code) and ast-grep (structural search and project rules), explains how to read their output, and how to turn a review finding into a permanent ast-grep rule.
---

# Code hygiene: jscpd and ast-grep

Two deterministic tools are on PATH (installed by `home.nix`). They answer different questions:

| Tool | Question | Needs a rule from you |
|---|---|---|
| `jscpd` | Which blocks of code are copies of each other? | No. It discovers copies. |
| `ast-grep` | Where does this code pattern occur? Is this project rule broken? | Yes. You write the pattern. |

jscpd finds a problem nobody told it about. After you fix it, an ast-grep rule stops it from coming back.

## Before you open a PR

1. If the repo has its own check (for example `npm run check` or `npm run hygiene` in `~/src/memory`), run it.
   It already includes both tools with the repo's settings. Do not raise a threshold or delete a rule to pass:
   fix the code.
2. If the repo has no check, look for copies you added:

   ```bash
   jscpd --silent --min-tokens 30 --pattern "**/*.ts" --ignore "**/*.test.ts" src
   ```

   Change `--pattern` for the language. Nix needs `--formats-exts nix:nix`. jscpd skips paths under dot folders
   (`.worktrees/`) without a warning, so run it from inside the worktree, on a relative path.
3. For each copy that involves your change: reuse the existing helper, or move both copies into one shared helper.
   Two copies that already differ in behaviour are a finding. Report the difference; do not pick one in silence.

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
copied), make it permanent in a repo that has `sgconfig.yml`:

1. Add `lint/rules/<id>.yml` with `id`, `language`, `severity: error`, a `message` that says what to do
   instead, and the `rule`.
2. Add `lint/tests/<id>-test.yml` with at least one `valid` and one `invalid` example (block scalars, `- |`).
3. Run `ast-grep test --skip-snapshot-tests` and `ast-grep scan`. Break the rule on purpose once and check that
   the test fails, so you know the rule really matches.
4. A rule must have zero hits when it lands. Fix existing hits in the same PR, or in a cleanup PR first.

## Limits

- jscpd finds exact and renamed copies, not code that does the same thing in a different way.
- jscpd output ends with advertising lines; ignore them.
- ast-grep from Nix may be older than the npm version a repo pins; rules that use only `pattern`, `kind`,
  `has`, `any`, `all` and `constraints` work in both.
