# Global instructions

## Name your cmux workspace after the task

I run each session in its own cmux window and find them by name, so an
accurate name is how I navigate. cmux's automatic name is taken from early
terminal output and is often noise (a warning banner, half a sentence).

When `$CMUX_TUI_TERMINAL_ID` is set (you run in a cmux 2.0 terminal), rename
this session's workspace as soon as the task is clear, usually right after my
first real request:

```bash
cmux workspace current rename "<task>"
```

- **16 characters at most.** The name shows on the sketchybar workspace bar,
  where each window pill is cut at 16 characters (`WM_WIN_CHARS` in
  darwin.nix; wider pills run under the notch). Anything past 16 is invisible,
  so a longer name is no better than a cut-off one.
- Put the distinguishing word first, since the end is what gets cut:
  `dwindle keys`, `cve triage`, `mx mouse tilt`, not `workspace: omniwm
  dwindle keys`. Skip the repo name unless it is the distinguishing part
  (`release-ops cve`).
- Rename again only if the task genuinely changes, not every turn.
- Do it silently. It is housekeeping, not something to report.
- Skip it if you are a subagent or fork. Subagents inherit the parent's
  environment, so the command would rename the parent's workspace.
- Use `current`, never an id, a name or `focused`. Inside a cmux terminal,
  `current` is this session's own workspace, even while I am focused on
  another window. Outside one (`$CMUX_TUI_TERMINAL_ID` unset), `current` is
  whatever I am looking at, so don't rename at all.

## Search with ripgrep, not grep

Use `rg` instead of `grep -r` when searching files. It is faster and skips
`.gitignore`d paths by default, so it does not return duplicate hits from
`.worktrees/` or `node_modules/`. Add `--no-ignore` when you need to search
ignored files. `rg` is installed via `home.nix`.

## Don't write code comments

The team decided to remove comments from code: they go stale and mislead
agents. Code you write or edit gets no comments.

- Make names, small functions and tests say what the code does. Put the why
  in the commit message or the PR description.
- When you change a file, you may delete its comments. Don't reword them: a
  reworded comment is a new comment.
- Keep only lines that a tool reads: a shebang, `//go:build`, `@ts-expect-error`,
  `eslint-disable`, `# shellcheck disable`, `# type: ignore`, `//nolint`, and
  licence headers.
- Markdown and other prose files are not code; this rule doesn't apply to them.

## Work in a git worktree, not the main checkout

Several agents work in the same repos at once. The checkout named after the
repo (`~/src/workspace`, `~/src/crew`) is shared by all of them, so it stays
on `main`, clean, matching `origin/main`. Changing it under another session
stomps on that session's work.

For any change you will commit, branch a worktree off the latest `main`:

```bash
git fetch origin
git worktree add .worktrees/<topic> -b <type>/<topic> origin/main
cd .worktrees/<topic>
```

- Make every edit, commit and push there. In the main checkout, never switch
  branches, commit, or leave edits. The only change it gets is
  `git pull --ff-only` on `main`.
- Check that `.worktrees/` is ignored (`git check-ignore -q .worktrees/x`).
  If it isn't, add it to `.git/info/exclude`, which stays local, rather than
  editing the repo's `.gitignore`.
- Rebase onto the latest `origin/main` before opening a PR, and again before
  it merges.
- After the PR merges, remove the worktree and its branch
  (`git worktree remove .worktrees/<topic>`, `git branch -d <type>/<topic>`),
  then fast-forward the main checkout.
- Reading, searching and running things without changing them need no
  worktree.
- A repo's own `AGENTS.md` or `CLAUDE.md` wins over this rule, for repos
  whose main checkout is also live data.

## Stacked PRs: use `gh stack`

When a PR builds on another PR's branch, manage the chain with the gh-stack
extension (`gh stack`, installed), not by hand with `cherry-pick` and
`gh pr create --base <parent>`. GitHub then knows it is a stack, and
restacking after a lower PR changes is one command.

- New stack: `gh stack init <branch1> <branch2>` (adopts existing branches,
  creates missing ones), or `gh stack add <branch>` on top of the current one.
- Open the PRs: `gh stack submit --auto` (draft by default; without `--auto`
  it opens an editor, which an agent can't use).
- PRs already open by hand: `gh stack link <pr1> <pr2> ...` (bottom to top).
- After a lower PR changes: `gh stack rebase --upstack`, then `gh stack push`.
  If other agents own branches in the stack, push only your own branch.
- `gh stack view` shows the stack; `gh stack <command> --help` for the rest.
- gh-stack stops if a lower branch is checked out in another worktree: keep
  a stack in one worktree.

## Mechanical Orchard security defaults

A safety baseline for agent sessions (Pi and Claude Code) on MO machines, carried over from mo-pi's managed block.

- Treat internet access as opt-in. Prefer local repository files, existing docs, and user-provided context before reaching for the network.
- Do not install packages or modify package manager state without explicit user confirmation. This includes `npm install`, `pnpm install`, `yarn add`, `pip install`, `pipx install`, `brew install`, `cargo install`, and similar commands.
- Do not use `curl | sh`, `wget | sh`, remote shell bootstrap scripts, or similar pipe-to-shell patterns. Download, inspect, and verify before executing anything fetched from the internet.
- Do not read credential or secret files unless the user explicitly asks and the need is clear. Examples include `.env`, `~/.ssh/*`, `~/.ai.env.toml`, `~/.secrets.nu`, and Pi or Claude Code auth files.
- Prefer small, reviewable changes over broad rewrites. If a command could affect files outside the current project, stop and ask first.
- If a tool or command unexpectedly asks for credentials, opens macOS Keychain, or prompts through a system credential helper, stop. That usually means the command was invoked through the wrong auth path.

These defaults are guardrails, not a substitute for thinking. If the user explicitly overrides one, follow their instruction for that task and keep the exception narrow.
