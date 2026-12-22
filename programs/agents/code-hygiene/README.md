# code-hygiene: global and per-repo code rules

`code-hygiene` checks code with two deterministic tools, in two layers.

| Layer | Where the rules live | What belongs there | Who approves a change |
|---|---|---|---|
| **Global** | This folder: `rules/<language>/`, `tests/`, `jscpd.json` | Rules that are true in any project (no shell strings in commands, no `eval`) | Mohib, through a workspace PR |
| **Repo** | The repo: `sgconfig.yml`, `lint/rules/`, `lint/tests/`, `.jscpd.json` | Rules about that repo's own code ("check process liveness only through `lock.ts`") | The repo owner, through a repo PR |

- **ast-grep** runs the rules: first the global set (`sgconfig.yml` here), then the repo's `sgconfig.yml` if it has one. The repo's rule tests (`ast-grep test`) must pass, or the run is a setup error.
- **jscpd** finds copied code, with the repo's `.jscpd.json` if it has one, else `jscpd.json` here (50-token minimum; TS, TSX, JS, JSX, Go, Python, Rust, Java, Kotlin, Elixir, bash and Nix; tests (including Go `*_test.go`, Python `test_*.py`/`*_test.py`, `test/` and `tests/` folders, and Rust `#[cfg(test)]` items), fixtures, generated files, `.worktrees/` and git-ignored files are skipped). Terraform/HCL is left out on purpose: copies between environments are normal there, and moving resources into a shared module changes their addresses, which can destroy and recreate live infrastructure. Files of any length are scanned: jscpd's own default skips files over 1000 lines, so `maxLines` and `maxSize` are raised unless the repo sets them.
- **qlty smells** (notes only, never a failure) report functions and files that are hard to read: complexity, deep nesting, long `&&`/`||` chains, many parameters or returns, and renamed copies that jscpd misses. See "Structure notes (qlty)" below.
- **Go dead code** (notes only, never a failure) lists unexported Go functions that nothing calls, found by `deadcode` from gotools. See "Dead code (Go)" below.
- **shellcheck and hadolint** (notes only, never a failure) check shell scripts and Dockerfiles in every repo that has them. See "Shell scripts and Dockerfiles" below.
- The rules check TypeScript and JavaScript (`.ts`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`), not `.tsx`. They catch the usual ways to write each call, not every one: a value passed through a variable or a namespace import (`cp.exec`) can get past them.

The command is on PATH (`home.nix`) and runs this folder's `code-hygiene.ts` live from `~/src/workspace`, so a rule change here reaches every agent when the main checkout is pulled. jscpd and ast-grep also come from `home.nix`.

## Modes

| Command | Checks | Duplicated code |
|---|---|---|
| `code-hygiene` | the whole repo | fails only above the repo's `.jscpd.json` `threshold`; otherwise prints a note. Either way it lists each copy (`copy: a.go:10-20 = b.go:30-40`, the 10 largest, then a count; `--json` has all) |
| `code-hygiene --staged` | only lines added in the staged change; refuses (exit 2) when a staged file also has unstaged edits, because the tools read the files on disk | fails when an added line is part of a copy |
| `code-hygiene --base [<ref>]` | lines added since the merge base with `<ref>` (default: `base` in the repo's `.code-hygiene.json`, else `origin/main`): committed, staged, unstaged, and every line of untracked files that are not git-ignored | same as `--staged` |

The two change modes never fail on old code, so they work in repos that have old copies or old rule hits.
The text report prints control characters in file names and notes as `\xNN`. `--json` prints the report as JSON; a copy finding has `endLine` and `other` (the other place). Exit codes: 0 clean, 1 findings, 2 setup error (tool missing, bad or refused config, a failing repo rule test, not a git repo, or a crash). On exit 1 the text report has one line that tells the agent how to react. The text report always ends with one verdict line, so `| tail -1` is enough: `code-hygiene: pass (0 findings; notes: 27 copies, 445 smells)`, `code-hygiene: FAIL (288 findings: 282 no-new-comments, 6 duplicate; notes: 1 smell)` (findings counted per rule, most first) or `code-hygiene: not checked (see the error above)`. A count of 0 is left out. The text prints the other findings before the `no-new-comments` findings, and only the first 50 of those, then `and N more new comments in K files; --json lists all`, so a few real findings are not lost among many comments. `--base` notes which commits it compared: `compared <HEAD> (HEAD, plus uncommitted and untracked files) with <merge base>, where it meets <base>` (12-character shas).

The last note says which files each check read: `files checked: rules 3, comments 4, copies 2 (2 skipped by design), smells 1 (2 skipped by design), shellcheck 1; read by no check: README.md, docs/x.md`. In `--staged` and `--base` the files are the changed files, and up to 10 unread ones are named; in full mode they are all files in the repo, and the unread ones are only counted. A check is listed only when it read or skipped a file, so a check that is switched off or whose tool is missing (it has its own `not checked` note) is absent. "Skipped by design" means a file in a language the check reads that it leaves out on purpose: tests, fixtures, paths in jscpd's `ignore`, files under jscpd's `minLines`, Go test files for deadcode. Files in a `.code-hygiene.json` `ignore` folder are out of scope for every check, so the line does not list them. A file name with a newline is missing from the `rules` count (ast-grep prints names raw, one per line); it is still counted by the other checks. The sources: ast-grep `--inspect entity` (files with at least one rule), the files jscpd read, the files given to qlty, deadcode and the linters, and the files whose comment syntax the comment check knows. `--json` has the same as `coverage`: `checked` and `skipped` (check name to files) and `unchecked` (files). `--json` has no verdict line; it has `copies` (full mode) and `smells` counts and `details`, with every copy noted in full mode (`file`, `start`, `end`, `other`) and every shown smell (`id`, `file`, `start`, `end`, `message`, `other`), with no limit. In `--staged` and `--base`, copies are findings, so `details.copies` is empty.

## Run log

Each check run adds one JSON line to `~/.local/state/code-hygiene/runs.jsonl` (under `$XDG_STATE_HOME` if it is an absolute path), so we can see which agents use the tool. `--help` and usage errors are not logged. Fields:

- `time`, `source` (`code-hygiene`, or the gate name), `mode` and `base`, `exit`, `findings` (`null` on a setup error), `smells` (`null` when qlty did not run; only the shown smells), `allSmells` (`true` with `--all-smells`, so smell counts with and without it can be told apart), `dead` (Go dead functions noted; `null` when not checked), `cwd`.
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
- `--mutants` is different: it runs the repo's `mutants.test` command once per mutant, imports the repo's `mutants.rules` file, and Stryker may load the repo's Babel config for `.js` files. All of it runs with your environment and network. Use `--mutants` only in repos whose tests you would run anyway.
- `.code-hygiene.json` may set `base`, the branch that `--base` compares with when no ref is given (for a repo whose work is not on `main`, for example `"base": "origin/onboarding"`). It must be a plain ref name: letters, digits, `.`, `_`, `/` and `-`, not starting with `.`, `/` or `-`, and without `..`. Names ending in `HEAD` are refused. The JSON report (`base`) and the run log name the base that was used. When the base is at HEAD (for example the current branch), the report says that only uncommitted lines were checked.

### Rust test modules

Rust keeps unit tests inside source files, so no file name rule can skip them. code-hygiene treats the item that a test-only `cfg` attribute starts (a module, function or `use`, also on the same line) as test code. Test-only means `#[cfg(test)]`, `#[cfg(all(…))]` with a test-only term, or `#[cfg(any(test, feature = "…"))]` where every other term is a feature (test helpers that a `testing` feature also exports). `not(test)` and `any(unix, test)` are normal code, because they are built outside tests too. It finds the end by counting braces outside strings (also strings that span lines), raw strings, chars and `//` or nested `/* */` comments; if the item never closes, nothing in that file counts as test code, so a parsing mistake reports more, not less. A copy or smell counts as test code only when it lies completely inside such an item. in full mode a copy is not noted when both sides are in tests, `--base` does not report a copy whose added side is in a test, and smells there are not noted. A copy from test code into normal code is still reported. In `database-replication` this removed 732 of 940 Rust copies, all between test modules. The duplicated-lines percentage still comes from jscpd and includes test copies, so a repo `threshold` counts them; a threshold failure therefore counts every copy, says how many are between Rust test modules, and lists the 10 largest. In full mode the `copies` count (in the verdict and `--json`) includes copies between Rust test modules only when the threshold fails.

## Structure notes (qlty)

code-hygiene runs `qlty smells` from the Nix package `programs/qlty` (qlty CLI, BSL 1.1). Its findings are **notes**: they never change the exit code. Rule: qlty runs fully offline.

- The wrapper sets `CODE_HYGIENE_QLTY` to the store path. qlty is not on PATH, so nothing else runs it by accident. Do not run the binary by hand: unsandboxed, qlty sends telemetry by default.
- qlty runs only inside `sandbox-exec` with all network denied (measured cost about 8 ms), with an environment of only `PATH`, a temporary `HOME` and `TMPDIR`, and `QLTY_TELEMETRY=off`, plus `--no-upgrade-check`. Without the macOS sandbox (Linux), or without `CODE_HYGIENE_QLTY`, the report says `qlty smells not checked`. A shell that is already sandboxed (for example a sandboxed reviewer subagent) cannot start a second sandbox. code-hygiene then tries a TCP connection to 127.0.0.1 port 9: if the outer sandbox refuses it (`EPERM`), the network is already blocked, and qlty and deadcode run without their own sandbox. Otherwise (the connection is refused normally, accepted, or the check itself fails) the note says the network is not shown to be blocked and the tool was not run; that is not a failure.
- qlty reads its config only from `<git root>/.qlty/qlty.toml`, so code-hygiene copies the files (copy-on-write on APFS) into a temporary git folder with its own config and deletes it afterwards. Nothing is written into the checked repo. That config clears qlty's own default excludes (`config/`, `db/`, `build/`, `testdata/` and others), so the scope is only code-hygiene's.
- Files: exactly the files the copy check scanned (jscpd's own list, so its `path`, `pattern`, `ignore` and dot-folder rules apply as they do for copies), that git also lists (no git-ignored files, nothing outside the repo), in a language qlty parses. With the global `jscpd.json` that is TS, TSX, JS, JSX, Go, Python, Rust, Java and Kotlin; Elixir, bash and Nix are copy-checked but qlty does not read them. A repo's `.jscpd.json` `formatsExts` can add Ruby, PHP, Swift, Scala, C#, C or C++, which qlty also reads. Smells inside Rust `#[cfg(test)]` items are not noted. When no file is in scope, full mode says `qlty smells: no files in scope`. Files over 1 MB are skipped; over 256 MB in total, smells are not checked.
- Checks and limits (qlty defaults, fire at the limit or more): function complexity (cognitive) 18, file complexity 50, nesting 5, boolean operators 4, parameters 6, returns 6, similar code by syntax-tree size (about 15 lines). These are the limits where qlty reports; what code-hygiene shows by default is narrower (next point). Tests check each function limit (complexity, nesting, boolean operators, parameters, returns), and one below it, in Go, Python and Rust, so a qlty upgrade that moves a limit fails them. Known qlty 0.681 behaviour: in TypeScript and JavaScript every compound assignment (`+=`, `-=`, `||=`, `??=` …) adds 1 to cognitive complexity (`qlty-analysis/src/lang/typescript_common.rs` counts all of them as conditional assignments); in a sample of 97 real TS smells it changed the result for 1. Files under about 5 lines get no smells, because jscpd does not list them as scanned. Exact copies are left to jscpd. A `[similar-code]` note ends with ` = <file>:<start>-<end>`, the other copy.
- Weaker smells are hidden unless `--all-smells` is given, and the report says how many it hid: `[nested-control-flow]`, `[return-statements]`, `[file-complexity]`, and `[function-complexity]` with a score under 25 (a smell whose message has no score is shown). In two samples rated by hand and by two blind reviewers (`sealed/reports/2026-12-16-code-hygiene-usefulness-sample.md` and `2026-12-17-code-hygiene-complexity-probes.md` in the memory repo) none of them was rated worth acting on: nesting 0 of 34 ratings, function complexity 18–24 0 of 16, returns and file complexity 0 of 6 (in Go, many returns are the normal `if err != nil { return err }` form, and file complexity names no place to change). Function complexity 25 and over was useful in 6 of 16 ratings. `--all-smells` is for splitting or restructuring a big file.
- Full mode prints a count by check and the 10 largest `smell:` lines (most lines first), then a count; `--json` `details.smells` has all of them. A big repo's full mode is about 25 lines, not 100. `--staged` and `--base` print only smells whose lines touch added lines, and `[file-complexity]` only for a file that is new in the change (one added line in a big old file is not the change's fault).
- qlty always reads every file in scope, also in `--staged` and `--base`, because similar code needs the whole tree. It uses all cores for about 1–2 s (5–17 CPU-seconds) on a repo the size of `~/src/memory`.
- The run log's `smells` field counts them (`null` when not checked). `--json` has the same `smells` count, and the smells in `details.smells`.

## Dead code (Go)

code-hygiene runs `deadcode` (from the Nix package gotools) on each Go module and notes the functions that no `main` package and no test can reach: `dead: <file>:<line> <name>`. Like smells, these are notes and never change the exit code. In a blind sample with two reviewers per item (`sealed/reports/2026-12-17-code-hygiene-complexity-probes.md` in the memory repo), all 8 sampled dead functions in release-train-generation were rated worth removing (16 of 16 ratings).

- The wrapper sets `CODE_HYGIENE_DEADCODE` to the store path. Without it, a repo with Go code gets `deadcode not checked: …`.
- It runs `deadcode -test -json ./...` once per `go.mod`, in the module's folder, inside `sandbox-exec` with all network denied, and with only `PATH` (the folder of `go` plus `/usr/bin:/bin`), `HOME`, `GOPATH`/`GOMODCACHE`/`GOCACHE` if set, and `GOPROXY=off`, `GOENV=off`, `GOTOOLCHAIN=local`, `GOFLAGS=` (empty), `GOTELEMETRY=off`. So it never downloads a module and never changes `go.mod` or `go.sum`. A module whose dependencies are not in the local module cache gets `deadcode not checked in <module>: …`, and so does a module with no `main` package and no test.
- `-test` makes tests count as callers, so a function that only a test calls is not noted.
- Only unexported functions and methods are noted, plus every function in a `main` package: another module can import an exported function of a library package, so deadcode cannot see all its callers.
- Not checked: `_test.go` files, modules and files under `vendor/` or `testdata/`, generated functions, and folders in the repo's `ignore` list. A failure note keeps the first and last error lines, so a missing dependency names the module.
- Full mode notes every dead function (the first 10, then `and N more …; --json lists all`). `--staged` and `--base` note only dead functions in Go files your change added lines to (up to 50), and skip the check when no Go file changed. The summary note says what to do: in change modes "delete those your change made dead, or call them"; in full mode "information: delete one only if your change made it dead or the user asks".
- Limits: a function that dies because you removed its last caller in another file is noted only in full mode. `--staged` runs deadcode on the working tree, so an unstaged caller hides a staged dead function. A `go.work` workspace is checked module by module: a library module that only another workspace module calls gets "no main package or test to start from", and its dead functions are not found.
- The verdict line, `--json` (`dead`, and `details.dead` with `file`, `line`, `name`) and the run log (`dead`) carry the count.
- On release-train-generation (`origin/onboarding`, 3 Go modules) a full run with deadcode took 7 s and noted 33 functions.

## Shell scripts and Dockerfiles

code-hygiene runs shellcheck on shell scripts and hadolint on Dockerfiles, in every repo that has them, and notes each issue at warning level or above: `lint: <file>:<line> [<code>] <message>`. Info and style issues are not noted. Like smells, these are notes and never change the exit code.

- The wrapper sets `CODE_HYGIENE_SHELLCHECK` and `CODE_HYGIENE_HADOLINT` to the Nix store paths. Without one, a repo with files for that tool gets `shellcheck not checked: …` or `hadolint not checked: …`.
- Shell scripts: `.sh` and `.bash` files (unless their shebang names another shell, such as zsh or fish), and files with no extension whose shebang is `sh`, `bash`, `dash` or `ksh` (directly or through `env`). Dockerfiles: `Dockerfile`, `Containerfile`, `Dockerfile.<name>` and `<name>.Dockerfile`, but not names ending in `.md`, `.txt`, `.dockerignore`, `.j2`, `.tmpl` and similar. Git-ignored files and folders in the repo's `ignore` list are skipped.
- Global defaults: shellcheck `-S warning`; hadolint's own defaults, with info and style issues dropped. hadolint also runs shellcheck on the shell in `RUN` lines.
- A repo changes them with the tools' own files in its root: `.shellcheckrc` (for example `disable=SC2034`) and `.hadolint.yaml` (for example `ignored: [DL3008]`).
  - shellcheck gets the repo root's `.shellcheckrc` through `--rcfile` (a copy without `external-sources` and `source-path`, so it never follows a `source` line out of the repo), or `--norc` when there is none. `.shellcheckrc` files in subfolders and in folders above the repo, such as `~/.shellcheckrc`, are not used.
  - Both tools run in the repo root with only `PATH=/usr/bin:/bin`, `LC_ALL=en_US.UTF-8`, `HOME=/var/empty` and, if set, `LOCALE_ARCHIVE`, so a personal config does not change the result.
  - Each run is stopped after 30 s (`<tool> not checked: <tool> took longer than 30 s and was stopped`). Only the first 256 bytes of a file are read to find its shebang.
- Full mode notes every issue (the first 10, then `and N more …; --json lists all`) as information. `--staged` and `--base` check only the files your change added lines to, and note only issues on added lines (up to 50), with "fix those on lines you added". hadolint names the first line of an instruction, so an issue counts as added when any line of that instruction (a `RUN` with `\` continuation lines) was added.
- The verdict line, `--json` (`lint`, and `details.lint` with `tool`, `file`, `line`, `code`, `level`, `message`) and the run log (`lint`) carry the count.
- Not covered: shell inside Concourse pipeline YAML and GitHub workflow files.
- Measured on 2026-12-17, full mode: imogen-toolchain-ops 34 issues in 9 files, compilers-ops 32 in 8, workspace 3 in 2. Most hadolint issues were `DL4006` (set `pipefail` before a pipe in `RUN`) and the version-pinning rules `DL3008` and `DL3018`.

## Mutation testing (TypeScript and JavaScript)

`code-hygiene --mutants --staged` (or `--base`) makes small changes ("mutants") to the TypeScript and JavaScript lines you added, runs the repo's tests on each, and notes the mutants that no test caught. A surviving mutant is a question: "would a test that fails here make the suite better?" It is a note, never a failure, and there is no score. It is opt-in: the other checks do not run in this mode.

- Tool: StrykerJS 10.1.1, packaged in `programs/stryker/` and passed in by the wrapper as `CODE_HYGIENE_STRYKER`. It works on a copy of the repo in a temp folder (never in place) with the `command` test runner, and leaves no files in the repo.
- Only added lines in non-test `.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs` and `.jsx` files are mutated (not `test/`, `tests/`, `__tests__/`, `*.test.*`, `*.spec.*`, `.d.ts`, or folders in the repo's `ignore` list).
- The repo sets the test command in `.code-hygiene.json`. Without it: `mutants not checked: set "mutants": { "test": … }`.

```json
{ "mutants": { "test": "node --test src/" } }
```

| Key | Meaning | Default |
|---|---|---|
| `test` | A fast command that runs the tests covering the changed code. Each mutant runs it once. | none |
| `disable` | Suppression rules to switch off in this repo (ids below) | `[]` |
| `rules` | A repo file (inside the repo) with more ignore plugins; each must be a Stryker `Ignore` plugin named `repo` | none |
| `budgetMinutes` | Time budget, 1–240 (see below) | 10 |
| `timeoutMinutes` | Hard limit for the whole run, 1–240; Stryker and its children are then stopped | 30 |
| `workers` | Parallel test runs, 1–4 | 2 |

**What you see.** One surviving mutant per line, picked in this order: a changed condition, comparison or `&&`/`||` first, then a removed block, then other kinds, a changed string last. Neighbouring lines of one added block where every mutant survived are one entry: "no test seems to reach these lines". At most 7 entries per file (the most useful kinds first, shown in line order); the rest are counted. Each entry has a stable id (`m` + 7 hex digits, from the file, the line text and the change), so an id survives a line move.

**Time budget.** Run time is about mutants × one test run ÷ workers; the size of the change does not predict it. A Stryker reporter plugin (`mutants/budget.mjs`) gets the planned mutants and the time of Stryker's first test run before any mutant runs. When the estimate is over `budgetMinutes`, it stops Stryker, and code-hygiene runs again without the least useful mutator kinds (order in `KEEP_ORDER`, from the 2026-12-20 pilot: object literals, `++`/`--` and strings go first, then removed calls (`CallExpression`), then removed blocks) and says what it left out. When even the most useful kind does not fit, it says so and does not run.

**Suppression rules** (`mutants/ignorers.mjs`, a Stryker ignore plugin). A rule skips a node and everything inside it; skipped mutants are counted per rule. There are no in-code suppression comments.

| Id | Skips |
|---|---|
| `logging` | debug, info, warning, trace and verbose log calls on `console`, `log`, `logger`, `logging` and `debugLog` (not error or fatal logs, `console.log`, `console.error` or a bare `log()`) |
| `quiet-block` | a block or `if` made only of log, cleanup and assert statements |
| `time-value` | numbers named timeout, delay, interval, deadline and similar, and timer delays |
| `env-default` | the default after `??` or `\|\|` of an environment variable |
| `tuning-constant` | top-level `UPPER_SNAKE` number or boolean constants |
| `capacity` | capacity hints such as `highWaterMark` (not `maxBuffer`) |
| `cleanup` | `close`, `closeSync`, `unref`, `clearTimeout` and similar statements |
| `temp-cleanup` | `rmSync`/`unlinkSync` statements in a `finally` block |
| `assert` | assertions in production code |
| `main-guard` | the check that the file runs as a program |
| `message-text` | literal text passed directly to `new …Error(…)` or an output call (not logic that builds the text) |
| `encoding` | encoding names such as `"utf8"` |
| `equivalent-catch` | a `catch` that does only what leaving it does anyway (`continue` at the end of a loop, `return;` when the `try` is the last statement of a function, `= undefined`) |

**Answers.** `code-hygiene answer <id> killed | changed | not-useful <reason> [--why "<text>"]` records one answer in the run log:

- `killed`: you added a test that fails with the mutant. code-hygiene checks it: it finds the mutant's code again by its first line and its whole text. When the file has identical copies of that code (now or when it was shown), it takes the copies whose 3 nearest non-blank lines above are the same as when it was shown. If their number is the same as when it was shown, it checks them all, and records killed only when Stryker catches the mutant in each one; otherwise it cannot tell which one was shown, and refuses. Then it runs the test command once (it must pass), then runs Stryker on that code only, with only that mutant's kind (its first test run is the second pass on the current code), and the same mutant (same kind, position in the line, original and replacement) must be caught. Otherwise the answer is refused (exit 2) and nothing is logged; the message names the line it checked, and says so when the code moved.
- `changed`: the mutant showed redundant or wrong code, and you changed the code.
- `not-useful <reason>`: reasons `equivalent`, `message-text`, `logging`, `timing`, `config`, `cleanup`, `hard-to-reach`, `cosmetic`, `other`. `equivalent` and `other` need `--why`. `equivalent` means no test through the code's normal inputs can tell the mutant from the original. Normal inputs are the documented entry points (CLI arguments, files, environment settings, the output of external tools, the parameters of an exported function), and the test must see the difference through a return value, a thrown error, a written file or printed text. Replacing built-ins, mocking library methods, or looking at object keys that no code reads does not count. An exported function that no CLI path calls is a normal input: a mutant there is `hard-to-reach` at most.
- `hard-to-reach` and `other` are cost reasons. When the run log is used to propose new suppression rules, only the noise reasons (`equivalent`, `message-text`, `logging`, `timing`, `config`, `cleanup`, `cosmetic`) count.

`code-hygiene answers` prints, from the run log, the useful share per mutator kind (killed and changed are useful), not-useful answers per agent, the reasons, and skipped mutants per rule. It is for review, never a gate.

Ids stay answerable after a new `--mutants` run: the last 200 shown mutants of each repo are kept. Identical lines in one file get different ids.

**File names.** Stryker takes a file and a line range only when the name is not a glob. code-hygiene escapes `[ ] * ? ( ) { }`, but a name with braces and a comma (`{a,b}.ts`) cannot be made safe, so such a file is skipped with a note. Mutants that Stryker reports for files outside the changed lines are not shown.

**Run log and state.** A `--mutants` run logs `mutants` (counts per kind and per rule; `byFile`, with `tested`, `killed`, `survived` and `ignored` for each file that had mutants, so a file's survivor rate is `survived / tested`; `shown`, `hiddenByFile`, `seconds`, `estimateSeconds`, and `notTested` per kind when the budget cut the run). The last shown mutants are kept per repo in `~/.local/state/code-hygiene/mutants/` (`CODE_HYGIENE_STATE` moves the state folder). One mutation run at a time on the machine: a second run says "another mutation run is going" and names the lock file. The lock holds the process id and an expiry time (the time limit plus a minute; twice the limit for a kill check). A lock whose process is gone, whose expiry has passed, or that has no sane expiry, is taken over. Stryker and the test command run in their own process group; when code-hygiene is stopped (Ctrl-C, or a harness that kills it), a small watcher stops that group within about a second, and a time-out kills it with SIGKILL.

## Switching off a global rule in one repo

Add `.code-hygiene.json` to the repo root:

```json
{ "disable": ["no-eval"] }
```

`"duplicates"` in the list switches off jscpd, `"smells"` switches off qlty, `"deadcode"` switches off the Go dead-code check, and `"shellcheck"` and `"hadolint"` switch off those linters. Any other key is a setup error, so a typo cannot silently switch off nothing. There are no in-code suppression comments, because the no-comments guard blocks new comments. The exceptions are the tools' own directives, which the guard lets through: `# shellcheck disable=…` and `# hadolint ignore=…`.

## Skipping folders that are not maintained code

To skip whole folders or files (records, evidence, vendored copies that are committed on purpose), list them under `ignore`:

```json
{ "ignore": ["agents/*/evidence"] }
```

- An entry is a path or glob **anchored at the repo root**, in every mode: `gen` skips `gen/`, not `src/gen/`; `*.gen.ts` skips only root-level files. Use `**/gen` to match at any depth.
- A file is skipped when it or any folder above it matches an entry, so a folder entry covers everything below it; a trailing `/` or `/**` is optional. `*` also matches names that start with a dot (`agents/*/evidence` covers `agents/.x/evidence`).
- Skipped files get no rule check, no copy check and no smells. `--staged`/`--base` do not pass them to ast-grep at all, and full mode passes `--globs !/<entry>`, which keeps a repo with thousands of such files fast.
- Refused (setup error): entries starting with `!`, `/`, `-` or a space, `.` or `./…`, entries containing `..`, `!` or a comma, and entries made only of wildcards (`*`, `**`), which would switch off everything.
- Use `ignore` only for content that is not code someone maintains (records, agent evidence, vendored copies committed on purpose). The repo owner adds it; do not use it to make a finding go away.

## Adding a rule

1. Write `rules/<language>/<id>.yml` (global) or `lint/rules/<id>.yml` (repo): `id`, `language`, `severity: error`, a `message` that says what to do instead, and the `rule`.
2. Write `tests/<id>-test.yml` or `lint/tests/<id>-test.yml` with at least one `valid` and one `invalid` example, as block scalars (`- |`).
3. Run `ast-grep test --skip-snapshot-tests` and `ast-grep scan` in the folder that has the `sgconfig.yml`. Break the rule once on purpose and see the test fail.
4. A new rule must have zero hits in the repos it applies to, or the PR fixes them.

## Moving a repo rule to the global layer

A repo rule moves here when it names no project paths or helpers, works for the language in general, and has caused no false alarms for some weeks. Remove the repo copy in the same change: `.code-hygiene.json` switches off only global rules, so a repo copy would stay on.

## Tests

`node --test programs/agents/code-hygiene/code-hygiene.test.ts` with jscpd and ast-grep on PATH, and `CODE_HYGIENE_QLTY` set to the Nix qlty (without it the tests that need the real qlty are skipped). The tests build throwaway git repos in the temp folder, and also run the global rules' own `ast-grep test`. `node --test programs/agents/code-hygiene/mutants.test.ts` tests mutation testing with a fake Stryker; with `CODE_HYGIENE_STRYKER` set to the Nix Stryker it also runs the real one on small repos.
