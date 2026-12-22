# Agent configuration (harness-neutral)

Single source of truth for agent content that is **not** specific to one
harness. Claude Code and Pi both read the directories here, via symlinks
declared in `home.nix`.

Harness-*specific* config stays in its own directory:
`programs/claude/` holds Claude's `settings.json`, hooks and beep-state.

## Layout

| Directory | Claude Code       | Pi                   |
|-----------|-------------------|----------------------|
| `skills/` | `~/.claude/skills`   | `~/.pi/agent/skills`  |
| `prompts/`| `~/.claude/commands` | `~/.pi/agent/prompts` |
| `instructions/` | `~/.claude/CLAUDE.md` (`shared.md` + `claude.md`) | `~/.pi/agent/AGENTS.md` (`shared.md` + `pi.md`) |

`instructions/` is assembled rather than linked: each harness gets the shared
rules plus its own file, concatenated at build time. See
[`instructions/README.md`](instructions/README.md).

Same content, different names per harness — Claude calls them "commands",
Pi calls them "prompt templates". Both are plain Markdown with optional
`name`/`description` frontmatter, so one file serves both.

Skills follow the [Agent Skills standard](https://agentskills.io), which both
harnesses implement: a directory containing `SKILL.md` with `name` and
`description` frontmatter.

## Why symlinks to one directory, not two copies

Two copies drift. The formats are already compatible, so there is nothing to
translate — verified against pi 0.85.1 before adopting this layout:

```bash
pi --skill           programs/agents/skills   # skill discovered and listed
pi --prompt-template programs/agents/prompts  # templates loaded
pi --prompt-template programs/agents/prompts "/grill-me"   # expands and runs
```

Claude skills and commands load into Pi unmodified, with no format changes.
The third check is the end-to-end one: invoking the real ported `/grill-me`
as a slash command expanded its body and the model acted on it, so these are
working commands under Pi and not merely files Pi tolerates.

## Frontmatter is required

Every `SKILL.md` needs YAML frontmatter with `name` and `description`:

```markdown
---
name: my-skill
description: Use when ...
---
```

Pi enforces this and silently **skips** a skill without it — no warning, the
skill is simply absent. Claude Code is more lenient and will list a skill
that has none, so a skill can work in Claude and be invisible in Pi.

The `nelson` skill hit exactly this — it worked in Claude and was silently
missing in Pi, which is how the rule was discovered. (That skill has since
been removed as unused.) To audit the rest:

```bash
for d in programs/agents/skills/*/; do
  head -1 "$d/SKILL.md" | grep -q '^---$' || echo "NO FRONTMATTER: $(basename $d)"
done
```

## Adding a skill or prompt

Drop it in `skills/<name>/SKILL.md` or `prompts/<name>.md`, then run
`homeswitch`. Both harnesses pick it up — no per-harness step.

Prompts may use `{{PLACEHOLDER}}` variables; this is Pi's prompt-template
syntax and several existing prompts (`teach.md`, `ultraimprove.md`) already
use it.

## Caveat: content written for one harness

The formats are portable; the *contents* are not always. A skill or prompt
that references Claude-only machinery — the `Task`/`Agent` tool,
`TeammateTool`, plan mode — loads cleanly in Pi but then instructs the model
to use tools that do not exist there.

Pi deliberately ships no sub-agents or plan mode; those are left to
extensions.

`prompts/agentswarm.md` was removed for exactly this: it was wholly about
orchestrating Claude's `TeammateTool`/`Task` system, so under Pi it was not
merely useless but actively misleading.

`prompts/review-pr` still has one such line — it asks for a `pr-deep-review`
sub-agent via the Task tool. The rest of it is harness-neutral, so it is kept
as-is; under Pi the model should review serially instead of fanning out.

**The second class is easier to miss: MCP tools.** Any `mcp__*` reference is
dead under Pi. That was originally because Pi had no MCP at all; since Pi 1.0
it does, but the conclusion is unchanged — `mcp__server__tool` is Claude's
naming scheme, and Pi's default `codemode` exposure does not surface MCP tools
as callable names in the prompt at all. A hardcoded `mcp__*` call will not
resolve.

As of 2026-09-23 there are **none left** in this directory: `skills/interrupt`
was deleted as obsolete, and `prompts/review-pr` now fetches stories with the
`sc` CLI instead of `mcp__shortcut__stories-get-by-id`. Everything here runs
under both harnesses.

Keep it that way. Audit for both classes:

```bash
grep -rln 'TeammateTool\|Task tool\|subagent_type\|EnterPlanMode' programs/agents/ --exclude=README.md
grep -rln 'mcp__' programs/agents/ --exclude=README.md
```

Both should print nothing. `--exclude=README.md` keeps this file's own examples
from matching — without it the audit looks dirty forever and you learn to
ignore it.

Prefer a CLI plus a skill over an MCP tool for anything with a plain HTTP API:
it works in both harnesses and costs context only when relevant. See
`docs/pi/mcp-porting.md`.

## Pi packages: run `pi-bootstrap`

Pi records installed packages in `~/.pi/agent/settings.json`, which Pi writes
at runtime — so nix cannot manage it without breaking Pi's ability to save
its own settings. Package installs are therefore a manual step, and
`pi-bootstrap` is that step kept in the repo:

```bash
pi-bootstrap   # installs all four packages
homeswitch     # links the Momentum skill
pi list        # confirm
```

Idempotent, so safe to re-run. On a new machine this is the one command
between a fresh `pi` and a fully-equipped one.

**`install.sh` runs the package half after every switch**
(`pi-bootstrap --packages-only`), so a brew upgrade of Pi and the packages
move together instead of drifting. It ends with a compatibility check that
asks pi-subagents whether it can start background children on this Pi, and
warns loudly if not (that is how Pi 1.2 dropping `chord` went unnoticed until
every background subagent failed). A failure only warns; it never fails the
switch. The MCP registration and sign-in remain a deliberate, manual first-time
step: run plain `pi-bootstrap` for that.

| Package | Why |
|---|---|
| `pi-guardrails` | MO security baseline: file protection, path access, permission gates |
| `pi-intercom` | agent-to-agent messaging between Pi sessions |
| `pi-subagents` | sub-agent delegation and parallel dispatch |
| `momentum-tracker` | Momentum story tracking |

### Sub-agents

Pi ships none by design — the README is explicit that sub-agents and plan
mode are left to extensions. Several shared skills assume them, so
`pi-subagents` fills the gap.

Verified rather than assumed:

```
single:   a `scout` child counted 29 .nix files under programs/  (correct)
parallel: two children returned 29 and 13, both correct, with overlapping
          runtimes (11.6s / 13.1s) -- genuinely concurrent, not sequential
```

Since 0.91 it registers nine small tools: `subagent` (starts children only),
`subagent_status`, `subagent_resume`, `subagent_stop`, `subagent_steer`,
`subagent_wait`, `subagent_reply`, `subagent_agents` and `subagent_workflow`.
`subagents_enable`, `subagent_supervisor`, `bg_wait` and the `pi-subagents`
skill are gone, and calls in the old shape (`subagent({ action })`,
`subagent({ workflow })`) are refused with the name of the new tool. Our
sessions have codemode on, so only `subagent` and `subagent_wait` are tools of
their own; a session calls the other seven inside a `codemode` script
(`await tools.subagent_status({ id })`). Measured on 2026-12-22 with a
headless Pi: a scout child, a probe-reviewer child and a codemode
`subagent_workflow` all completed.

The `scout`, `worker` and `delegate` overrides list `mem_log` and `mem_ask`.
0.91 fails a child whose tools are not all present, so in a session started
with `MEM_DISABLE=1` (no memory tools) those three agents fail with
"requested unavailable child tools: mem_log, mem_ask".

Agent definitions are markdown with `name`/`description` frontmatter: a
superset of Claude's `.claude/agents/*.md`, adding `tools`, `thinking` and
`inheritSkills`. Built-ins (`scout`, `reviewer`, `oracle`, `worker`,
`researcher`, `evidence-auditor`, `delegate`) work with no configuration.

Custom agents live in `programs/agents/pi-subagents/` and are linked into
`~/.pi/agent/agents/` (user scope, every project). Add one only when the
built-ins don't fit (Mohib: try the built-ins first).

- **`comms`**: the one child trusted with `codemode`, which reaches the MCP
  servers (Notion, Slack). The built-ins' tool allowlists leave codemode out,
  so they can't. Its prompt confines it to the exact page, channel and text
  named in its task: it asks rather than guessing, and it returns a short
  receipt. Managers should launch it rarely, batch one page or channel per
  launch, and never use it to report progress.
- **`probe-reviewer`**: a reviewer that runs its own probes (tests, builds, a
  real `docker buildx`) instead of asking its manager to. Its definition loads
  `~/src/memory/src/probe/extension.ts`, which runs every bash command under
  nono, writing only a scratch folder, and refuses pushes, `gh`, registries,
  pipelines and shared Docker changes. Loading its own extension turns off the
  ambient ones (guardrails, memory) for this child; the sandbox replaces them.
  It runs on Sonnet 5.5 with thinking medium, because Opus reviews cost too
  much; a launcher can pass `model` for one run that needs more.
  See `~/src/memory/docs/probe-reviewer.md`.

Chosen from eight competing npm packages because it shares an author with
`pi-intercom` — already installed here — and the two integrate: an agent
definition can declare `contact_supervisor` so a child can message its
parent.

## Claude plugins in Pi

Pi has no plugin system, but a Claude plugin that is *only skills* ports
fine — Pi implements the same Agent Skills standard.

**Momentum** is the worked example. Its plugin is a skill plus a
`momentum-api` script over the HTTP API (no MCP), and its credentials live in
`~/.momentum/credentials`, which is harness-independent. Both agents use the
same login.

It needs two steps rather than one:

```bash
pi install git:github.com/mechanical-orchard/momentum-tracker
homeswitch   # links the skill into ~/.pi/agent/skills
```

The second step exists because that repo keeps the skill at
`plugins/momentum/skills/momentum` rather than a top-level `skills/`, and
ships no `pi` manifest — so Pi's package auto-discovery misses it. Verified:
without the link the skill is absent from `pi`'s skill list; with it,
`momentum` appears and works against the live API.

`home.activation.linkMomentumSkillForPi` creates that link. Do **not** point
it at Claude's plugin cache instead: that path embeds the plugin version
(`.../momentum/0.23.1/`) and old versions are orphaned on upgrade, so it
would break silently on the next bump.

## Pi-specific notes

Pi's binary comes from the `pi-coding-agent` brew in `darwin.nix`
(homebrew-core, with `autoUpdate`/`upgrade` on, so it tracks releases).

`~/.pi/agent/` runtime state is deliberately **not** managed by Nix:

- `settings.json` — Pi writes theme, `lastChangelogVersion`, and the default
  model saved with Ctrl+S in the model picker
- `auth.json`, `models-store.json`, `trust.json` — credentials, model catalog
  cache, per-project trust decisions

Symlinking any of these into the read-only Nix store would make Pi fail on
write, the same `EACCES` trap documented for Claude plugins in
`programs/claude/README.md`.

Pi packages (the analogue of Claude plugins) install to `~/.pi/agent/git/` or
`~/.pi/agent/npm/` and are listed in `settings.json` under `packages`. Because
that file is mutable, packages are installed with the CLI rather than declared
in Nix:

```bash
pi install git:github.com/mechanical-orchard/pi-guardrails@v0.15.0
pi list
```
