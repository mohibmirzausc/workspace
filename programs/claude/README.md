# Claude Code Configuration

This directory contains my Claude Code configuration, managed via Nix home-manager.

## Files

- **settings.json** - Global Claude settings including hooks, marketplaces, enabled plugins, and base permissions
- `~/.claude/CLAUDE.md` (global instructions) is built from `../agents/instructions/` (`shared.md` + `claude.md`), shared with Pi
- **beep-state** - Beep notification preference (ENABLED/DISABLED)
- **hooks/** - Hook scripts that run during Claude Code execution
  - **tool-after.sh** - Beeps when Claude stops or asks a question, outside cmux only (cmux plays its own notification sound)
  - **permission-gate.ts** - PreToolUse hook for `Bash`, run live from `~/src/workspace` with `node`: asks before dangerous commands (`rm -rf`, `sudo`, `dd of=`, ...) using `checkDangerousCommand` and the default permission-gate config loaded from Pi's installed pi-guardrails checkout (`~/.pi/agent/git/github.com/mechanical-orchard/pi-guardrails`), so both harnesses share Pi's default dangerous-command rule list. Pi's config overrides and session grants are not shared. In `claude -p` an ask is a deny when approval is required and nobody can answer. Off with `CLAUDE_PERMISSION_GATE=0`; `CLAUDE_PERMISSION_GATE_GUARDRAILS_DIR` points it at another checkout. A hook failure is non-blocking (exit 1: Claude shows a hook-failed notice with the reason) and normal Claude permissions still apply.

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
