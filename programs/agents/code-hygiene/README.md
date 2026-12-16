# code-hygiene: global and per-repo code rules

`code-hygiene` checks code with two deterministic tools, in two layers.

| Layer | Where the rules live | What belongs there | Who approves a change |
|---|---|---|---|
| **Global** | This folder: `rules/<language>/`, `tests/`, `jscpd.json` | Rules that are true in any project (no shell strings in commands, no `eval`) | Mohib, through a workspace PR |
| **Repo** | The repo: `sgconfig.yml`, `lint/rules/`, `lint/tests/`, `.jscpd.json` | Rules about that repo's own code ("check process liveness only through `lock.ts`") | The repo owner, through a repo PR |

- **ast-grep** runs the rules: first the global set (`sgconfig.yml` here), then the repo's `sgconfig.yml` if it has one. The repo's rule tests (`ast-grep test`) must pass, or the run is a setup error.
- **jscpd** finds copied code, with the repo's `.jscpd.json` if it has one, else `jscpd.json` here (50-token minimum; tests (including Go `*_test.go` and Python `test_*.py`/`*_test.py`), fixtures, generated files, `.worktrees/` and git-ignored files are skipped). Files of any length are scanned: jscpd's own default skips files over 1000 lines, so `maxLines` and `maxSize` are raised unless the repo sets them.
- The rules check TypeScript and JavaScript (`.ts`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`), not `.tsx`. They catch the usual ways to write each call, not every one: a value passed through a variable or a namespace import (`cp.exec`) can get past them.

The command is on PATH (`home.nix`) and runs this folder's `code-hygiene.ts` live from `~/src/workspace`, so a rule change here reaches every agent when the main checkout is pulled. jscpd and ast-grep also come from `home.nix`.

## Modes

| Command | Checks | Duplicated code |
|---|---|---|
| `code-hygiene` | the whole repo | fails only above the repo's `.jscpd.json` `threshold`; otherwise prints a note. Either way it lists each copy (`copy: a.go:10-20 = b.go:30-40`, at most 50, then a count) |
| `code-hygiene --staged` | only lines added in the staged change; refuses (exit 2) when a staged file also has unstaged edits, because the tools read the files on disk | fails when an added line is part of a copy |
| `code-hygiene --base [<ref>]` | lines added since the merge base with `<ref>` (default: `base` in the repo's `.code-hygiene.json`, else `origin/main`): committed, staged, unstaged, and every line of untracked files that are not git-ignored | same as `--staged` |

The two change modes never fail on old code, so they work in repos that have old copies or old rule hits.
The text report prints control characters in file names and notes as `\xNN`. `--json` prints the report as JSON; a copy finding has `endLine` and `other` (the other place). Exit codes: 0 clean, 1 findings, 2 setup error (tool missing, bad or refused config, a failing repo rule test, not a git repo, or a crash). On exit 1 the text report ends with one line that tells the agent how to react.

## Run log

Each check run adds one JSON line to `~/.local/state/code-hygiene/runs.jsonl` (under `$XDG_STATE_HOME` if it is an absolute path), so we can see which agents use the tool. `--help` and usage errors are not logged. Fields:

- `time`, `source` (`code-hygiene`, or the gate name), `mode` and `base`, `exit`, `findings` (`null` on a setup error), `cwd`.
- `harness` (`claude` when `CLAUDECODE` is set, else `pi` when `PI_CODING_AGENT` is set), `agent` (`MEM_AGENT`), `session` (Claude: `MEM_SESSION`, else `CLAUDE_CODE_SESSION_ID`; Pi: `PI_SESSION_ID`, else `MEM_SESSION`), `parent` (`PI_SUBAGENT_PARENT_SESSION`, for a Pi subagent). A Pi subagent inherits its parent's `MEM_AGENT`; `session` and `parent` tell them apart.

- A repo gate that calls jscpd and ast-grep itself adds its line with `code-hygiene record --source <gate name> --exit <code>` (`mode` and `findings` are then `null`).
- `CODE_HYGIENE_LOG=<absolute path>` writes elsewhere; `CODE_HYGIENE_LOG=off` writes nothing. Relative paths are ignored, so the log never lands in the checked repo.
- The folder is created `0700` and the file `0600`.
- A log that cannot be written never changes the result or the output.

## What the repo layer may configure

code-hygiene runs in repos that other people wrote, so it does not trust their configuration files fully:

- A repo `sgconfig.yml` with `customLanguages` is refused, because ast-grep would load a native library from the repo.
- A repo `.jscpd.json` may use only these keys: `path`, `pattern`, `ignore`, `format`, `formatsExts`, `minTokens`, `minLines`, `maxLines`, `maxSize`, `threshold`, `mode`, `gitignore`, `absolute`, `ignorePattern`, `noSymlinks`, `skipLocal`, `reporters`, `silent`, `output`. Others (such as `store`, which makes jscpd load a module) are refused, and jscpd always runs with an in-memory store. Output settings are replaced by code-hygiene's own.
- A `jscpd` key in `package.json` is refused, because jscpd would merge it in. Move the settings to `.jscpd.json`.
- A rule that a repo copies from the global layer is reported once.
- `.code-hygiene.json` may set `base`, the branch that `--base` compares with when no ref is given (for a repo whose work is not on `main`, for example `"base": "origin/onboarding"`). It must be a plain ref name: letters, digits, `.`, `_`, `/` and `-`, not starting with `.`, `/` or `-`, and without `..`. Names ending in `HEAD` are refused. The JSON report (`base`) and the run log name the base that was used. When the base is at HEAD (for example the current branch), the report says that only uncommitted lines were checked.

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

A repo rule moves here when it names no project paths or helpers, works for the language in general, and has caused no false alarms for some weeks. Remove the repo copy in the same change: `.code-hygiene.json` switches off only global rules, so a repo copy would stay on.

## Tests

`node --test programs/agents/code-hygiene/code-hygiene.test.ts` with jscpd and ast-grep on PATH. The tests build throwaway git repos in the temp folder, and also run the global rules' own `ast-grep test`.
