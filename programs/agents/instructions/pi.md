## Don't trip the permission gate

pi-guardrails' permission gate stops any bash command it considers dangerous and waits for me to press a key.
For a hosted or unattended agent, that wait can last hours, because nobody is watching its window. A child
subagent has no window at all, so its command is simply blocked. Write commands that don't trigger it:

- **Never `rm -rf`, `rm -fr` or `rm -r -f`.** Any `rm` with both recursive and force flags triggers it, even on
  `/tmp`. Don't clean up scratch files at all: put them in `mktemp -d` or `/tmp` and leave them, since macOS clears
  them. If a delete is really needed, use `rm -r <path>` without `-f`, as its own command.
- Don't type `sudo` in a command: the gate stops it before my Touch ID prompt ever appears. Root work goes through a
  script I've approved that calls sudo itself, such as `install.sh`. Run it in the background (`run_background`, or
  `nohup … &`) and tell me to expect a Touch ID prompt. sudo uses Touch ID here, including inside tmux.
- Don't chain cleanup onto a check with `;` or `&&`. One flagged word in a long compound command blocks the
  whole thing.

If a command you need is flagged anyway, say so and ask me, rather than finding a way around the gate.

## Subagents

When you launch subagents with pi-subagents:

- Run them in the background (`async: true`, the default). A foreground child runs inside your process
  without extensions: no shared memory and no guardrails.
- pi-subagents 0.91: `subagent` only starts children. Its other tools (`subagent_status`, `subagent_resume`,
  `subagent_stop`, `subagent_workflow`, …) are called inside a `codemode` script, because codemode is on:
  `return await tools.subagent_status({ id: "<run id>" })`. `subagent_wait` replaces `bg_wait`.
- Name the agent type: `scout` for read-mostly reconnaissance (it returns a context summary), `worker` for
  implementation edits, `delegate` for a small general task. `claude-code`, `codex-exec` and `cursor-agent`
  run an external CLI outside Pi, its extensions and the shared memory: use them only when asked to.
- `scout`, `worker` and `delegate` can call `mem_log` and `mem_ask` (overrides in `home.nix`), but their
  prompts don't carry the memory guidance. When a child should record what it learns, say so in its task.
  Each child writes its own ledger file, linked to your session.
