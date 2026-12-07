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
  - **Memory hooks** (`SessionStart` for `startup|resume|clear|compact`, `PreToolUse` for `Write|Edit|MultiEdit|NotebookEdit|Bash`) - run `mem hook claude session-start` and `mem hook claude pre-tool-use`, the shared memory's own CLI (owned by `~/src/memory`, see its `docs/claude-code.md`). `mem` runs in place from the `~/src/memory` checkout, so Pi's extension and Claude use the same memory code with no copy here. Session start gives Claude the memory guidance and catalog, and after a compaction `START_HERE.md`; it also sets `MEM_AGENT=claude-$USER`, `MEM_SESSION` and `MEM_HARNESS=claude-code` through `CLAUDE_ENV_FILE`, so `mem log` in Bash writes the session's own ledger file. The guard denies the same writes and commands as Pi's memory guard. Off with `MEM_DISABLE=1`. Without `mem` on `PATH` (`features.memory` off) both hooks do nothing.
  - **subagent-start.ts** - SubagentStart hook for `scout|worker|reviewer|delegate`, run live from `~/src/workspace` with `node`: adds Pi's own agent body for that type as `additionalContext`, plus a short Claude Code notes block (tool name mapping, no `contact_supervisor`/`watchdog_diff`, return the full result in the final message unless the task asks for a file, ignore Pi extension setup, write files only when the task gives ownership; these notes override Pi-specific mechanics). It reads exactly two paths, in order: the Pi user file `~/.pi/agent/agents/<type>.md`, then the pi-subagents package builtin `~/.pi/agent/npm/node_modules/pi-subagents/agents/<type>.md`; it does not repeat Pi's full agent discovery (project agents, settings overrides). A candidate counts only if it is a regular file of at most 256 KiB (symlinks are followed and, like the files, are trusted local config); the file is opened non-blocking and checked and read through that one descriptor; a directory, FIFO, oversize or unreadable file is skipped for the next candidate. The header is stripped by whole-line `---` markers (optional BOM, CRLF ok, empty header ok); a file with no opening marker or an unterminated header is used whole. The Claude side is only the header files in `agents/` (name, description from Pi, Claude tool names, `model: inherit`), installed to `~/.claude/agents/` as store-backed links, not copies; the reviewer has only `Read, Grep, Glob`, like Pi's read-only reviewer (no Bash). An unlisted agent type prints nothing to stdout or stderr; no usable body file prints a line on stderr; bad input prints its error on stderr; all exit 0, so Claude gets a plain subagent. `CLAUDE_SUBAGENT_HOME` replaces the home directory for tests.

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

## What's Not Here

Runtime state remains in `~/.claude/` and is NOT version controlled:
- `history.jsonl` - Session history
- `plugins/` - Plugin cache and metadata
- `debug/`, `file-history/`, `session-env/`, etc. - Runtime state

## Project-Local Overrides

Per-project settings can be added via `.claude/settings.local.json` in each project.
These extend/override the global settings.

Example: `workstations/.claude/settings.local.json` adds `Bash(nix run:*)` permission.
