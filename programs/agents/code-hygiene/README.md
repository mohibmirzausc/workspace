# code-hygiene: global and per-repo code rules

`code-hygiene` checks code with two deterministic tools, in two layers.

| Layer | Where the rules live | What belongs there | Who approves a change |
|---|---|---|---|
| **Global** | This folder: `rules/<language>/`, `tests/`, `jscpd.json` | Rules that are true in any project (no shell strings in commands, no `eval`) | Mohib, through a workspace PR |
| **Repo** | The repo: `sgconfig.yml`, `lint/rules/`, `lint/tests/`, `.jscpd.json` | Rules about that repo's own code ("check process liveness only through `lock.ts`") | The repo owner, through a repo PR |

- **ast-grep** runs the rules: first the global set (`sgconfig.yml` here), then the repo's `sgconfig.yml` if it has one. The repo's rule tests (`ast-grep test`) must pass, or the run is a setup error.
- **jscpd** finds copied code, with the repo's `.jscpd.json` if it has one, else `jscpd.json` here (50-token minimum, tests and generated files ignored).

The command is on PATH (`home.nix`) and runs this folder's `code-hygiene.ts` live from `~/src/workspace`, so a rule change here reaches every agent when the main checkout is pulled. jscpd and ast-grep also come from `home.nix`.

## Modes

| Command | Checks | Duplicated code |
|---|---|---|
| `code-hygiene` | the whole repo | fails only above the repo's `.jscpd.json` `threshold`; otherwise prints a note |
| `code-hygiene --staged` | only lines added in the staged change | fails when an added line is part of a copy |
| `code-hygiene --base <ref>` | only lines added since the merge base with `<ref>` (default `origin/main`), committed or not | same as `--staged` |

The two change modes never fail on old code, so they work in repos that have old copies or old rule hits.
`--json` prints the report as JSON. Exit codes: 0 clean, 1 findings, 2 setup error (tool missing, bad config, a failing repo rule test, not a git repo).

## Switching off a global rule in one repo

Add `.code-hygiene.json` to the repo root:

```json
{ "disable": ["no-eval"] }
```

`"duplicates"` in the list switches off jscpd. Any other key is a setup error, so a typo cannot silently switch off nothing. There are no in-code suppression comments, because the no-comments guard blocks new comments.

## Adding a rule

1. Write `rules/<language>/<id>.yml` (global) or `lint/rules/<id>.yml` (repo): `id`, `language`, `severity: error`, a `message` that says what to do instead, and the `rule`.
2. Write `tests/<id>-test.yml` or `lint/tests/<id>-test.yml` with at least one `valid` and one `invalid` example, as block scalars (`- |`).
3. Run `ast-grep test --skip-snapshot-tests` and `ast-grep scan` in the folder that has the `sgconfig.yml`. Break the rule once on purpose and see the test fail.
4. A new rule must have zero hits in the repos it applies to, or the PR fixes them.

## Moving a repo rule to the global layer

A repo rule moves here when it names no project paths or helpers, works for the language in general, and has caused no false alarms for some weeks. Remove the repo copy in the same change.

## Tests

`node --test programs/agents/code-hygiene/code-hygiene.test.ts` with jscpd and ast-grep on PATH. The tests build throwaway git repos in the temp folder.
