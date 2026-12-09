# Claude Code Configuration

This directory contains my Claude Code configuration, managed via Nix home-manager.

## Files

- **settings.json** - Global Claude settings including hooks, marketplaces, enabled plugins, and base permissions
- `~/.claude/CLAUDE.md` (global instructions) is built from `../agents/instructions/` (`shared.md` + `claude.md`), shared with Pi
- **beep-state** - Beep notification preference (ENABLED/DISABLED)
- **hooks/** - Hook scripts that run during Claude Code execution
  - **tool-after.sh** - Beeps when Claude stops or asks a question, outside cmux only (cmux plays its own notification sound)
  - **reply-style.ts** - UserPromptSubmit hook, run live from `~/src/workspace` with `node`: adds the text of `~/.claude/reply-style.md` to each typed prompt as `additionalContext`. The skip rules (empty prompt, `/` and `!` lines, prompt already contains the file's first line) are `replyStyleFor` in `../pi/extensions/reply-style.ts`, the same function Pi uses. The hook also skips non-interactive runs (`CLAUDE_CODE_SESSION_ATTENDED=0` or `CLAUDE_CODE_ENTRYPOINT=sdk-cli`, so moab and `claude -p` are unchanged). Off with `CLAUDE_REPLY_STYLE=0`; `CLAUDE_REPLY_STYLE_FILE` points it at another file (it mirrors Pi's `PI_REPLY_STYLE_FILE`); the reminder file is trusted prompt input. Fails open. `~/.claude/reply-style.md`, `~/.pi/agent/reply-style.md` and Pi's `reply-style.ts` are out-of-store links to this checkout, so an edit to `programs/agents/reply-style.md` reaches both harnesses on the next prompt with no `homeswitch`.
  - **no-comments.ts** - PreToolUse hook for `Edit|Write|MultiEdit`, run live from `~/src/workspace` with `node`: denies a call that adds code comments, with the reason text from `decide()` in `../pi/extensions/no-comments.ts`, the same function Pi's guard uses. `Write` and a plain `Edit` go to `decide()` as Pi's `write` and `edit`; `MultiEdit` (edits applied in order) and `Edit` with `replace_all` are applied to the file first and judged as a `write` of the real result. Off with `CLAUDE_NO_COMMENTS=0`. Fails open on bad input, an unreadable file or an `old_string` that is not in the file. Pi's `no-comments.ts` is an out-of-store link to this checkout, so an edit to the module reaches both harnesses with no `homeswitch`.
  - **permission-gate.ts** - PreToolUse hook for `Bash`, run live from `~/src/workspace` with `node`: asks before dangerous commands (`rm -rf`, `sudo`, `dd of=`, ...) using `checkDangerousCommand` and the default permission-gate config loaded from Pi's installed pi-guardrails checkout (`~/.pi/agent/git/github.com/mechanical-orchard/pi-guardrails`), so both harnesses share Pi's default dangerous-command rule list. Pi's config overrides and session grants are not shared. In `claude -p` an ask is a deny when approval is required and nobody can answer. The hook always reads that fixed checkout, which is the one Pi's package bootstrap installs; without it the hook fails open (exit 1). On Linux `install.sh` does not run that bootstrap. Off with `CLAUDE_PERMISSION_GATE=0`. A hook failure is non-blocking (exit 1: Claude shows a hook-failed notice with the reason) and normal Claude permissions still apply.
  - **secret-files.ts** - PreToolUse hook for `Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|Bash`, run live from `~/src/workspace` with `node`: denies access to secret files the way Pi's pi-guardrails `policies` feature does, with the rule's own block message (`{file}` filled in). It imports `compilePolicies`, `BLOCKED_TOOLS`, `createPolicyRules`, `extractTargets` and `checkAction` from the pinned pi-guardrails checkout (`~/.pi/agent/git/github.com/mechanical-orchard/pi-guardrails`), so patterns, `allowedPatterns`, `onlyIfExists`, shell parsing, redirects and glob expansion are Pi's code. Tool mapping: `Read`→`read`, `Write`→`write`, `Edit`/`MultiEdit`/`NotebookEdit`→`edit`, `Grep`→`grep`, `Glob`→`find`, `Bash`→`bash`; like Pi it checks only `path`/`file_path` (`notebook_path` for notebooks), not a Grep `glob` or a Glob `pattern`. The effective config is the checkout's `DEFAULT_CONFIG` merged with `~/.pi/agent/extensions/guardrails.json` (`$PI_CODING_AGENT_DIR` if set) and the nearest project `.pi/extensions/guardrails.json` above the hook input's `cwd`, with Pi's rule-by-id merge, `applyBuiltinDefaults`, `enabled` and `features.policies`, so a change made in `/guardrails:settings` at global or project scope reaches both harnesses on the next tool call. Pi's session-only (memory) scope and its config migrations are not applied (a legacy value such as `features.policies: "disabled"` counts as on here until Pi has migrated the file); the loader in the checkout cannot be imported by `node` (TypeScript under `node_modules`), so the file read and merge are re-implemented here. The hook reads the config on every call, while a running Pi session keeps the config it loaded, so the two match for the same config on disk, not always for the same moment. Shared limits, the same in Pi: every word of a shell command counts as a possible file, so `grep .env README.md` is denied when a `.env` exists in the working directory, and a `cd` inside the command is not followed (`cd service && cat .env` checks `./.env`). Off with `CLAUDE_SECRET_FILES=0`. Fails open on its own errors, including an unreadable or malformed config file (exit 1, one stderr line), and after its 10 s `timeout` (Claude then runs the call without a decision).
  - **Memory hooks** (`SessionStart` for `startup|resume|clear|compact|fork`, since a fork is a new Claude session, `PreToolUse` for every tool except `SubagentHandback`, a second `PreToolUse` entry on `Bash` for `mem hook claude subagent-identity` (inside one of Claude's own subagents it prefixes a command that runs `mem` with an `export` of that subagent's own `MEM_AGENT` and `MEM_SESSION`, so its `mem log` lands in its own ledger file linked to the parent session, as with pi-subagents children; the subagent-start notes tell the subagent not to set them itself), `PostToolUse` and `PostToolUseFailure` for `^(Read|Bash|Grep|Glob)$` (memory read and miss tracking, with a 10 s timeout so a slow `mem` never holds a tool call for Claude's 600 s default), plus `UserPromptSubmit`, `Stop`, `StopFailure`, `SessionEnd` and `Notification` with matcher `idle_prompt` for hosted agents' busy/idle markers), and an `asyncRewake` `SessionStart` and `Stop` entry for `mem hook claude ask-waiter` (a background waiter, one per session, that wakes an idle session when a blocking or `--wake` answer to one of its `ASKS.md` questions is waiting and shows the answer; quiet answers do not wake it and arrive with the next prompt; `Stop` starts it again after each turn, because an `asyncRewake` hook fires once; it gets Claude's process id as `MEM_HOOK_PARENT` and ends when that process is gone or when `SessionEnd` reaches `mem hook claude stop` (`/clear`, `/resume`, `/exit`; that entry has `timeout: 10`, because Claude cancels `SessionEnd` hooks after a shared 1.5 s budget otherwise, which a loaded Mac exceeds); it gives up after 55 minutes, and answers that wait longer arrive at the next prompt through `prompt-submit`, whose output is the answer context) - run `mem hook claude session-start`, `pre-tool-use`, `post-tool-use`, `prompt-submit` and `stop` (the last for `Stop`, `StopFailure`, `SessionEnd` and `idle_prompt`, which fires about 60 s after Claude finishes a response: a best-effort extra idle signal after a completed turn, not Esc recovery, since it did not fire after an Esc in the live check; Esc is handled by memory's transcript check), the shared memory's own CLI (owned by `~/src/memory`, see its `docs/claude-code.md`). `mem` runs in place from the `~/src/memory` checkout, so Pi's extension and Claude use the same memory code with no copy here. Session start gives Claude the memory guidance and catalog, and after a compaction `START_HERE.md`; it also sets `MEM_AGENT=claude-$USER`, `MEM_SESSION` and `MEM_HARNESS=claude-code` through `CLAUDE_ENV_FILE`, so `mem log` in Bash writes the session's own ledger file. The guard denies the same writes and commands as Pi's memory guard. Off with `MEM_DISABLE=1`. Without `mem` (`features.memory` off) all of these hooks do nothing, except that a `probe-reviewer` call is then blocked; a failing `mem` in the session-start, post-tool-use, prompt-submit and stop hooks exits 1 (non-blocking), never 2. `settings.json` also sets `skipDangerousModePermissionPrompt: true`, so a hosted agent started with `--dangerously-skip-permissions` does not stop at the accept dialog (which would write that key to the read-only `~/.claude/settings.json`). `permissions.defaultMode: "bypassPermissions"` makes bypass the starting mode for new Claude sessions unless a flag or a higher-priority setting overrides it (Mohib, 2026-12-07). This includes unflagged `claude -p` runs, where writes and shell calls that Manual mode would refuse now run. PreToolUse hooks stay active in bypass mode; the permission gate's `ask` was checked live and still prompts.
  - **subagent-start.ts** - SubagentStart hook for `scout|worker|reviewer|delegate|probe-reviewer`, run live from `~/src/workspace` with `node`: adds Pi's own agent body for that type as `additionalContext`, plus a short Claude Code notes block (tool name mapping, no `contact_supervisor`/`watchdog_diff`, return the full result in the final message unless the task asks for a file, ignore Pi extension setup, write files only when the task gives ownership; these notes override Pi-specific mechanics). It reads exactly two paths, in order: the Pi user file `~/.pi/agent/agents/<type>.md`, then the pi-subagents package builtin `~/.pi/agent/npm/node_modules/pi-subagents/agents/<type>.md`; it does not repeat Pi's full agent discovery (project agents, settings overrides). A candidate counts only if it is a regular file of at most 256 KiB (symlinks are followed and, like the files, are trusted local config); the file is opened non-blocking and checked and read through that one descriptor; a directory, FIFO, oversize or unreadable file is skipped for the next candidate. The header is stripped by whole-line `---` markers (optional BOM, CRLF ok, empty header ok); a file with no opening marker or an unterminated header is used whole. The Claude side is only the header files in `agents/` (name, description from Pi, Claude tool names, `model: inherit`), installed to `~/.claude/agents/` as store-backed links, not copies; the reviewer has only `Read, Grep, Glob`, like Pi's read-only reviewer (no Bash). An unlisted agent type prints nothing to stdout or stderr; no usable body file prints a line on stderr; bad input prints its error on stderr; all exit 0, so Claude gets a plain subagent. `CLAUDE_SUBAGENT_HOME` replaces the home directory for tests.
  - **mem-pre-tool-use.sh** - the PreToolUse wrapper around `mem hook claude pre-tool-use`, run as `/bin/bash -p <Nix store path of mem-pre-tool-use.sh>` from the managed policy file `/Library/Application Support/ClaudeCode/managed-settings.json` (not the checkout and not `~/.claude`: the probe sandbox must not depend on a mutable checkout, and a repository's `"disableAllHooks": true` cannot turn off managed hooks, while the other live hooks stay live from `~/src/workspace`). The file is built from `managed-settings.json` and `managed-settings.nix` and installed as a root-owned copy by `system.activationScripts.extraActivation` in `darwin.nix`, together with a root-owned marker `/Library/Application Support/ClaudeCode/.managed-by-workspace`. The activation installs the file only if it is absent or the marker exists; an existing `managed-settings.json` without the marker is left untouched, the activation prints one `warning:` line on stderr saying the probe hook was NOT installed and how to fix it, and still succeeds. On Linux (`homeConfigurations.linux`) there is no managed policy: `home.nix` builds `~/.claude/settings.json` from `settings.json` plus the same entry with the command `/bin/bash -p "$HOME/.claude/hooks/mem-pre-tool-use.sh"`, so `settings.json` stays the only copy and carries no probe entry itself. Removing the Nix code does not delete the installed file and neither does a rollback to a generation without this code, so a manual removal is needed in both cases: `sudo rm "/Library/Application Support/ClaudeCode/managed-settings.json" "/Library/Application Support/ClaudeCode/.managed-by-workspace"`, then `sudo rmdir "/Library/Application Support/ClaudeCode"` if nothing else is in the folder. Until then the stale file keeps running the old wrapper; once its store path is garbage-collected, `bash` fails to start it and `onFailure: "block"` denies every matching PreToolUse call in every Claude session that loads the file. `-p` (privileged mode) makes bash ignore `BASH_ENV`, `ENV`, `SHELLOPTS` and `BASHOPTS`, so a startup file that prints a banner or an inherited `errexit` cannot change the hook output; `/bin/bash` is macOS bash 3.2, so the script avoids newer bash features. It uses no `PATH` lookup except for `mem` itself: `/bin/cat`, `/usr/bin/jq` (a macOS system binary: `-rwxr-xr-x root wheel 2225280 Nov 5 21:22`) and `/usr/bin/perl`; `mem` is `/etc/profiles/per-user/$USER/bin/mem` if that exists, else `mem` on `PATH`. It requires the input to be exactly one JSON object and takes three fixed flags from a real JSON parse: top-level `agent_type == "probe-reviewer"`, `tool_name == "SubagentHandback"` and `tool_name == "Bash"` (exact string comparisons, so `"Bash "` is not Bash and a non-string `agent_type` is not a probe). `/usr/bin/jq` is the primary parser; when it is missing or fails, `/usr/bin/perl` with the core `JSON::PP` module does the same parse, so escaped keys and values are decoded the same way and an `Agent` launch that only has `tool_input.subagent_type` set to `probe-reviewer` is a normal call. The probe is identified only by Claude's top-level `agent_type` on subagent tool calls (shown on Claude 2.1.337 in the probe-live hook stdin); an event without it is a normal session. Only when neither parser can parse the input as exactly one object does the wrapper fall back to a text match: input containing `probe-reviewer` anywhere exits 2 (a normal call that merely mentions the name is blocked too), any other input exits 0 with a `{"systemMessage": ...}` warning and `mem` is not run.
    - **Time budget**: reading stdin, parsing it, running `mem` and parsing its answer share one 20 s budget, well under the 30 s settings timeout. A `perl` reader collects stdin (in full, with no size cap, so a large Write or Edit input reaches `mem` intact) and stops at the 17 s mark, which leaves 3 s for output parsing and cleanup. If stdin is not complete by then, the text read so far is parsed like any input: a complete object is classified (a probe exits 2, a normal call exits 0 with a warning), anything else is blocked as unreadable (exit 2). A failed reader is blocked the same way. The original stdin goes to `mem`, which runs under a `perl` supervisor: `mem` gets its own process group and the time left until the 17 s mark, at which the whole process group gets TERM and, 1 s later, KILL, so a child in that group that holds stdout cannot outlast the deadline; the group is also killed when `mem` exits. A descendant that leaves the process group is not cleaned up. The supervisor reports its outcome on a first line (`exit N`, `signal N`, `timeout` or `overflow`) ahead of the output, so a `mem` that exits 142 or 143, or dies of SIGALRM or SIGTERM, is reported as that exit or signal and never as a timeout or an overflow. `mem`'s stdout is read up to 1 MiB and more counts as a failure; `mem`'s stderr is discarded (sent to `/dev/null`), so nothing from it reaches Claude and the wrapper's own output stays small.
    - **Managed settings entry** (only `hooks.PreToolUse`, not in `settings.json`): command `/bin/bash -p <Nix store path of mem-pre-tool-use.sh>`, matcher `^(?!SubagentHandback$)` (a JavaScript regex, so every tool except exactly `SubagentHandback` reaches the hook; a subagent's report must not depend on the gate starting), `"timeout": 30` and `"onFailure": "block"`. The default hook timeout is 600 s, so it is set explicitly: 30 s is above the 20 s `mem` deadline and keeps a stuck wrapper from holding a tool call for ten minutes; with `onFailure: "block"` a wrapper that cannot start or reaches the 30 s timeout blocks the call instead of letting it through the normal permission flow. The wrapper itself never exits with anything but 0 or 2, so `onFailure` only matters when the wrapper cannot run at all. The wrapper still exits 0 at once for a parsed `SubagentHandback` without calling `mem`.
    - **Normal session**: `mem` missing: exit 0, nothing printed. `mem` failed, timed out, was killed by a signal or `perl` missing: exit 0 and one JSON object `{"systemMessage": ...}` as a warning. Empty `mem` output: exit 0, nothing printed. Exactly one object that is a valid `PreToolUse` deny (`hookSpecificOutput.hookEventName` `PreToolUse`, `permissionDecision` `deny`, string `permissionDecisionReason`): the wrapper prints a rebuilt canonical deny. Anything else (other objects, a missing `hookEventName`, malformed text) is dropped and replaced by one fixed `{"systemMessage": ...}` warning, because with `"onFailure": "block"` invalid hook output would block the tool call. Healthy `mem` prints only empty output or a deny for a normal call.
    - **`probe-reviewer` call (not a handback)**: exit 2 with a reason on stderr if `mem` is missing, fails, times out, prints nothing (a `mem` without the probe sandbox, before memory PR #56), or prints anything but exactly one JSON object whose `hookSpecificOutput.hookEventName` is `PreToolUse` and which is either a `deny` with a string reason or, for exactly `Bash`, an `allow` whose `updatedInput.command` is a string starting (at the start of the string, not of a line) with `'/<abs path>/nono' run ` (a leading `/` after the quote, so a relative `'tools/nono'` is rejected). A valid answer is not forwarded: the wrapper prints a new object with only `hookEventName`, `permissionDecision` and the reason or `updatedInput.command`, so extra fields from `mem` never reach Claude. Other fields of the model's `tool_input` (`timeout`, `description`, `run_in_background`) are not part of the rewrite and are dropped for a probe's Bash call.
    - **Without `jq`** the `perl` `JSON::PP` parse above classifies the call and validates and rebuilds `mem`'s answer by the same rules, so a probe's sandboxed rewrite and a normal call's ledger deny reach Claude as without `jq`. `/usr/bin/jq` and `/usr/bin/perl` are part of macOS. With neither parser the wrapper cannot classify the call: it exits 2 for every session and `mem` is not run.
    - The matcher excludes only `SubagentHandback`, so the hook sees every other tool call of a subagent, not just writes and Bash; the cost is one `bash`, one `jq`, two `perl` (input reader and `mem` supervisor) and one `mem` start per tool call of any tool.
  - **probe-reviewer** (`agents/probe-reviewer.md`, same SubagentStart hook; needs memory PR #56 in the `mem` the wrapper finds): a Pi `probe-reviewer` with only Bash, every Bash command wrapped in nono with a scratch folder, other tools denied. The sandbox is not network-free: memory `src/probe/sandbox.ts:45-47` allows the configured domains. `MEM_DISABLE=1` turns off the memory guard, not the probe sandbox. nono still allows writes under `/tmp` and `/var/folders` (F-189), same as Pi, so the sandbox protects home and repos, not other scratch folders. The wrapper accepts only a rewrite whose nono path is one quote-delimited segment, so a nono path containing an apostrophe is rejected: the probe call is blocked, never run unsandboxed.

The scripts marked "run live" are run from the `~/src/workspace` main checkout
on each matching Claude event, so a change there reaches every running Claude
session at once. Pi reads the same checkout: it rereads `reply-style.md` on
each typed prompt, but it loads its extension code (`reply-style.ts`,
`no-comments.ts`) once, so a code change reaches a Pi session only after it
reloads its extensions (`/reload` or a restart). Some text and rules come from
elsewhere: the subagent bodies from the installed `~/.pi/agent/agents`, the
permission-gate rules from the pi-guardrails checkout. So keep the main
checkout on `main`, clean, matching `origin/main`: change these files only in a
worktree (`.worktrees/<topic>`), through a PR, then `git pull --ff-only` in the
main checkout.

Only Claude-specific config lives here. Skills and commands are shared with
Pi and live in `programs/agents/` — see `programs/agents/README.md`. They are
symlinked to `~/.claude/skills` and `~/.claude/commands` from there.

## Activation

These files are symlinked to `~/.claude/` via home-manager configuration in `home.nix`.

To apply changes:
```bash
homeswitch
```

## Plugins

Plugins are declared **declaratively in settings.json**, not with the `claude plugin` CLI.

`claude plugin marketplace add` writes to `~/.claude/settings.json`, which home-manager
symlinks read-only into the Nix store. The command therefore fails here with:

```
EACCES: permission denied, open '/nix/store/...-home-manager-files/.claude/settings.json.tmp...'
```

Instead, add two entries to `settings.json` and run `homeswitch`:

- `extraKnownMarketplaces.<marketplace-name>` - registers the marketplace source
- `enabledPlugins["<plugin>@<marketplace>"]` - enables the plugin

Claude Code reads both at startup and installs the plugin into its own cache, so no
mutable state needs to be committed. The marketplace name must match the `name` field
in the source repo's `.claude-plugin/marketplace.json`.

Private marketplace repos are cloned over your existing GitHub auth (SSH keys or `gh`),
so the repo must be readable by your account.

### Currently declared

| Plugin | Marketplace | Source |
| --- | --- | --- |
| `superpowers` | `superpowers-marketplace` | `obra/superpowers-marketplace` |
| `momentum` | `momentum-tracker` | `mechanical-orchard/momentum-tracker` |

Both halves must be present for a plugin to be reproducible. `superpowers` was listed in
`enabledPlugins` without a matching `extraKnownMarketplaces` entry, so it only resolved
because its marketplace had been registered imperatively in `~/.claude/plugins/` — a
fresh machine would have enabled a plugin from an unknown marketplace. Its source is now
declared too.

### Upgrading a plugin

`settings.json` declares *which* plugins are enabled, not which **version**. There is
no version or pin field in `extraKnownMarketplaces` / `enabledPlugins`, and `homeswitch`
does not upgrade plugins — once a plugin is in the cache, Claude Code keeps using that
version until an explicit update runs. So a plugin can sit silently stale for months
while upstream moves on (momentum did exactly this: declared at 0.14.0, upstream 0.17.0).

Unlike `claude plugin marketplace add`, the update commands only write to the mutable
`~/.claude/plugins/` cache, never to `settings.json` — so they work fine here despite
the read-only Nix store symlink:

```bash
claude plugin marketplace update momentum-tracker && \
    claude plugin update momentum@momentum-tracker
```

Restart Claude Code afterwards to load the new version, and confirm with
`claude plugin list`.

To avoid doing this by hand, open `/plugin` → Marketplaces → select the marketplace →
enable auto-update. That toggle is mutable per-machine state, so Nix cannot capture it
and it must be set once per machine. There *is* an `autoUpdate: true` field on
`extraKnownMarketplaces` entries, but it is honoured only in **managed** (org-deployed)
settings, so it cannot be used from this repo's user-scope `settings.json`.

## What's Not Here

Runtime state remains in `~/.claude/` and is NOT version controlled:
- `history.jsonl` - Session history
- `plugins/` - Plugin cache and metadata
- `debug/`, `file-history/`, `session-env/`, etc. - Runtime state

## Project-Local Overrides

Per-project settings can be added via `.claude/settings.local.json` in each project.
These extend/override the global settings.

Example: `workstations/.claude/settings.local.json` adds `Bash(nix run:*)` permission.
