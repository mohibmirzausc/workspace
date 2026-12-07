import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "mem-pre-tool-use.sh");

const envelope = (fields: Record<string, unknown>) => JSON.stringify({ hook_event_name: "PreToolUse", ...fields });
const normalInput = envelope({ tool_name: "Read", tool_input: { file_path: "/tmp/x" } });
const probeInput = envelope({ tool_name: "Bash", agent_id: "a1", agent_type: "probe-reviewer", tool_input: { command: "pwd" } });
const handbackInput = envelope({ tool_name: "SubagentHandback", agent_id: "a1", agent_type: "probe-reviewer", tool_input: { message: "done" } });
const probeReadInput = envelope({ tool_name: "Read", agent_id: "a1", agent_type: "probe-reviewer", tool_input: { file_path: "/tmp/x" } });
const nestedProbeInput = envelope({ tool_name: "Bash", tool_input: { command: "echo hi", agent_type: "probe-reviewer" } });
const escapedKeyProbeInput = '{"hook_event_name":"PreToolUse","tool_name":"Bash","agent_id":"a1","agent\\u005ftype":"probe-reviewer","tool_input":{"command":"pwd"}}';
const invalidJsonProbeInput = '{"agent_type":"probe-reviewer","tool_name":"Bash", broken';

const nono = "'/opt/homebrew/bin/nono' run --allow x -- sh -c 'pwd'";
const hookOutput = (fields: Record<string, unknown>) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } });
const nonoAllowJson = hookOutput({ permissionDecision: "allow", updatedInput: { command: nono } });
const plainAllowJson = hookOutput({ permissionDecision: "allow" });
const rewrittenWithoutNonoJson = hookOutput({ permissionDecision: "allow", updatedInput: { command: "pwd" } });
const denyJson = hookOutput({ permissionDecision: "deny", permissionDecisionReason: "no" });

type Options = { dir?: string; path?: string; timeout?: number; edit?: (text: string) => string };

function run(stdin: string, fakeMem: string | null, options: Options = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  if (fakeMem !== null) {
    const file = join(dir, "mem");
    writeFileSync(file, `#!/bin/sh\n${fakeMem}\n`);
    chmodSync(file, 0o755);
  }
  let path = script;
  if (options.edit) {
    path = join(dir, "wrapper.sh");
    writeFileSync(path, options.edit(readFileSync(script, "utf8")));
  }
  const env = { ...process.env, USER: "no-such-user", PATH: options.path ?? `${dir}:/usr/bin:/bin` };
  return spawnSync("/bin/bash", [path], { input: stdin, encoding: "utf8", env, timeout: options.timeout ?? 15000 });
}

function printing(...jsons: string[]) {
  return jsons.map((json) => `printf '%s\\n' '${json.replaceAll("'", "'\\''")}'`).join("\n");
}

const systemMessageOf = (stdout: string) => (JSON.parse(stdout) as { systemMessage: string }).systemMessage;

test("a normal call with mem missing exits 0 silently", () => {
  const result = run(normalInput, null);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
});

test("a probe-reviewer call with mem missing exits 2 with a reason", () => {
  const result = run(probeInput, null);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /probe-reviewer/);
});

test("a normal call with mem exiting 2 exits 0 with a systemMessage warning", () => {
  const result = run(normalInput, "echo mem-broke >&2; exit 2");
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /failed with exit 2/);
});

test("a normal call with mem exiting 1 exits 0 with exactly one JSON object", () => {
  const result = run(normalInput, "exit 1");
  assert.equal(result.status, 0);
  assert.deepEqual(Object.keys(JSON.parse(result.stdout)), ["systemMessage"]);
});

test("a probe-reviewer call with mem exiting 1 exits 2", () => {
  const result = run(probeInput, "echo mem-broke >&2; exit 1");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /mem-broke/);
  assert.match(result.stderr, /probe-reviewer/);
});

test("a normal call prints mem's output unchanged with exit 0", () => {
  const result = run(normalInput, printing(denyJson));
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("a normal call with non-JSON mem output exits 0 with a systemMessage and no raw text", () => {
  const result = run(normalInput, "echo not-json-garbage");
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /not one JSON object/);
  assert.doesNotMatch(result.stdout, /not-json-garbage/);
});

test("a normal call with two JSON objects from mem exits 0 with a systemMessage and no mem output", () => {
  const result = run(normalInput, printing(denyJson, plainAllowJson));
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /not one JSON object/);
  assert.doesNotMatch(result.stdout, /permissionDecision/);
});

test("a normal call with one valid deny object from mem forwards it unchanged", () => {
  const result = run(normalInput, printing(denyJson));
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("a probe deny is printed as the canonical object with exit 0", () => {
  const result = run(probeInput, printing(denyJson));
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("mem receives the stdin unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const recorded = join(dir, "stdin.json");
  const result = run(probeInput, `cat > '${recorded}'; exit 0`, { dir });
  assert.equal(result.status, 2);
  assert.equal(readFileSync(recorded, "utf8"), probeInput);
});

test("a probe-reviewer Bash call with mem exiting 0 and no output exits 2 naming the missing sandbox", () => {
  const result = run(probeInput, "exit 0");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /this mem has no probe sandbox; update ~\/src\/memory/);
});

test("a normal call with mem exiting 0 and no output exits 0", () => {
  const result = run(normalInput, "exit 0");
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
});

test("a probe Bash call with a valid nono rewrite is passed through with exit 0", () => {
  const result = run(probeInput, printing(nonoAllowJson));
  assert.deepEqual([result.status, result.stdout], [0, `${nonoAllowJson}\n`]);
});

test("a probe Bash call with an allow and no rewrite exits 2", () => {
  const result = run(probeInput, printing(plainAllowJson));
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /probe-reviewer/);
});

test("a probe Bash call with a rewrite that is not a nono command exits 2", () => {
  assert.equal(run(probeInput, printing(rewrittenWithoutNonoJson)).status, 2);
});

test("a probe Bash call with {} exits 2", () => {
  assert.equal(run(probeInput, printing("{}")).status, 2);
});

test("a probe Bash call with text output exits 2", () => {
  assert.equal(run(probeInput, "echo started").status, 2);
});

test("a probe Read call with an allow exits 2", () => {
  assert.equal(run(probeReadInput, printing(nonoAllowJson)).status, 2);
});

test("a probe Read call with a deny is passed through with exit 0", () => {
  const result = run(probeReadInput, printing(denyJson));
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("a probe call with several output values ending in a valid allow exits 2 with nothing printed", () => {
  const result = run(probeInput, printing("{}", nonoAllowJson));
  assert.deepEqual([result.status, result.stdout], [2, ""]);
});

test("a probe call with two valid decisions exits 2", () => {
  assert.equal(run(probeInput, printing(denyJson, denyJson)).status, 2);
  assert.equal(run(probeInput, printing(nonoAllowJson, nonoAllowJson)).status, 2);
});

test("a probe call with a wrong hookEventName exits 2", () => {
  const wrong = JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } });
  assert.equal(run(probeInput, printing(wrong)).status, 2);
  const wrongAllow = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", permissionDecision: "allow", updatedInput: { command: nono } } });
  assert.equal(run(probeInput, printing(wrongAllow)).status, 2);
});

test("a probe call with a missing hookEventName exits 2", () => {
  const deny = JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" } });
  assert.equal(run(probeInput, printing(deny)).status, 2);
  const allow = JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: { command: nono } } });
  assert.equal(run(probeInput, printing(allow)).status, 2);
});

test("a probe deny with a non-string reason exits 2", () => {
  assert.equal(run(probeInput, printing(hookOutput({ permissionDecision: "deny", permissionDecisionReason: 7 }))).status, 2);
});

test("a probe allow with extra conflicting fields is rebuilt without them", () => {
  const noisy = JSON.stringify({
    continue: false,
    decision: "approve",
    systemMessage: "hi",
    suppressOutput: true,
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "ok", additionalContext: "x", updatedInput: { command: nono, run_in_background: true, timeout: 999999 } },
  });
  const result = run(probeInput, printing(noisy));
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(nonoAllowJson));
  assert.equal(result.stdout, `${nonoAllowJson}\n`);
});

test("a probe deny with extra conflicting fields is rebuilt without them", () => {
  const noisy = JSON.stringify({
    continue: true,
    decision: "approve",
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no", updatedInput: { command: "rm -rf /" }, additionalContext: "x" },
  });
  const result = run(probeInput, printing(noisy));
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("a probe Bash rewrite that matches the nono prefix only on its second line exits 2", () => {
  const second = hookOutput({ permissionDecision: "allow", updatedInput: { command: `pwd\n${nono}` } });
  const result = run(probeInput, printing(second));
  assert.deepEqual([result.status, result.stdout], [2, ""]);
});

test("a probe call whose input holds two JSON objects is a probe and an allow is refused", () => {
  const result = run(`${probeInput}\n${probeInput}`, printing(nonoAllowJson));
  assert.deepEqual([result.status, result.stdout], [2, ""]);
});

test("a probe call with two input objects and mem missing exits 2", () => {
  assert.equal(run(`${probeInput}${probeInput}`, null).status, 2);
});

test("a normal call whose input holds two JSON objects exits 0 with mem missing", () => {
  assert.deepEqual([run(`${normalInput}\n${normalInput}`, null).status], [0]);
});

test("a probe call whose tool_name is \"Bash \" does not get a rewrite", () => {
  const input = envelope({ tool_name: "Bash ", agent_type: "probe-reviewer", tool_input: { command: "pwd" } });
  assert.equal(run(input, printing(nonoAllowJson)).status, 2);
});

test("a probe call whose tool_name is \"Bash\\nX\" does not get a rewrite", () => {
  const input = envelope({ tool_name: "Bash\nX", agent_type: "probe-reviewer", tool_input: { command: "pwd" } });
  assert.equal(run(input, printing(nonoAllowJson)).status, 2);
});

test("a call whose agent_type is not a string is a normal call", () => {
  for (const agentType of [["probe-reviewer"], { name: "probe-reviewer" }, 7, null]) {
    const input = envelope({ tool_name: "Bash", agent_type: agentType, tool_input: { command: "pwd" } });
    assert.deepEqual([run(input, null).status], [0]);
  }
});

test("a normal call with a nested probe-reviewer agent_type and mem missing exits 0", () => {
  const result = run(nestedProbeInput, null);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
});

test("a probe call with an escaped agent_type key and mem missing exits 2", () => {
  assert.equal(run(escapedKeyProbeInput, null).status, 2);
});

test("invalid JSON containing the probe pattern with mem missing exits 2", () => {
  assert.equal(run(invalidJsonProbeInput, null).status, 2);
});

test("invalid JSON without the probe pattern with mem missing exits 0", () => {
  assert.equal(run("{broken", null).status, 0);
});

test("a probe SubagentHandback is not sent to mem and exits 0 silently", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const ran = join(dir, "ran");
  const result = run(handbackInput, `touch '${ran}'; exit 1`, { dir });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  assert.equal(existsSync(ran), false);
});

test("a probe SubagentHandback exits 0 with mem missing, failing, empty, denying or rewriting", () => {
  for (const mem of [null, "exit 1", "exit 0", printing(denyJson), printing(nonoAllowJson), printing("{}", denyJson), "echo text"]) {
    const result = run(handbackInput, mem);
    assert.deepEqual([result.status, result.stdout], [0, ""]);
  }
});

const withoutJq = (text: string) => text.replace("jq_bin=/usr/bin/jq", "jq_bin=/nonexistent/jq");

test("without jq a probe call exits 2 even if mem would deny", () => {
  assert.equal(run(probeInput, printing(denyJson), { edit: withoutJq }).status, 2);
  assert.equal(run(probeInput, printing(nonoAllowJson), { edit: withoutJq }).status, 2);
});

test("without jq a probe SubagentHandback is blocked, which is why the matcher excludes it", () => {
  assert.equal(run(handbackInput, "exit 0", { edit: withoutJq }).status, 2);
});

test("without jq a normal call still reaches mem and exits 0", () => {
  const result = run(normalInput, printing(denyJson), { edit: withoutJq });
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("the wrapper works with a PATH that holds nothing but mem", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  assert.equal(run(probeInput, printing(nonoAllowJson), { dir, path: dir }).stdout, `${nonoAllowJson}\n`);
  assert.equal(run(normalInput, printing(denyJson), { dir, path: dir }).stdout, `${denyJson}\n`);
});

test("mem in the per-user profile is used before mem on PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const profileBin = join(dir, "profiles", "no-such-user", "bin");
  mkdirSync(profileBin, { recursive: true });
  writeFileSync(join(profileBin, "mem"), `#!/bin/sh\n${printing(denyJson)}\n`);
  chmodSync(join(profileBin, "mem"), 0o755);
  const result = run(normalInput, "exit 0", { dir, edit: (text) => text.replace("/etc/profiles/per-user/", `${dir}/profiles/`) });
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("a probe call with a mem that answers after the deadline exits 2", () => {
  const result = run(probeInput, "exec sleep 25", { timeout: 40000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /did not answer within 20s/);
});

test("a normal call with a mem that answers after the deadline exits 0 with a systemMessage", () => {
  const result = run(normalInput, "exec sleep 25", { timeout: 40000 });
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /did not answer within 20s/);
});
