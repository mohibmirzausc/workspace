import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "mem-pre-tool-use.sh");

const envelope = (fields: Record<string, unknown>) => JSON.stringify({ hook_event_name: "PreToolUse", ...fields });
const normalInput = envelope({ tool_name: "Read", tool_input: { file_path: "/tmp/x" } });
const probeInput = envelope({ tool_name: "Bash", agent_id: "a1", agent_type: "probe-reviewer", tool_input: { command: "pwd" } });
const handbackInput = envelope({ tool_name: "SubagentHandback", agent_id: "a1", agent_type: "probe-reviewer", tool_input: { message: "done" } });
const dockerProbeInput = envelope({ tool_name: "Bash", agent_id: "a1", agent_type: "probe-reviewer-docker", tool_input: { command: "pwd" } });
const probeReadInput = envelope({ tool_name: "Read", agent_id: "a1", agent_type: "probe-reviewer", tool_input: { file_path: "/tmp/x" } });
const nestedProbeInput = envelope({ tool_name: "Bash", tool_input: { command: "echo hi", agent_type: "probe-reviewer" } });
const escapedKeyProbeInput = '{"hook_event_name":"PreToolUse","tool_name":"Bash","agent_id":"a1","agent\\u005ftype":"probe-reviewer","tool_input":{"command":"pwd"}}';
const escapedValueProbeInput = '{"hook_event_name":"PreToolUse","tool_name":"Bash","agent_id":"a1","agent_type":"probe\\u002dreviewer","tool_input":{"command":"pwd"}}';
const escapedKeyAndValueProbeInput = '{"hook_event_name":"PreToolUse","tool_name":"Bash","agent\\u005ftype":"probe\\u002dreviewer","tool_input":{"command":"pwd"}}';
const mainSessionAgentLaunchInput = '{"session_id":"a767624d","cwd":"/private/tmp/cp-pf4.jDHS/proj","prompt_id":"be4b2821","permission_mode":"default","effort":{"level":"medium"},"hook_event_name":"PreToolUse","tool_name":"Agent","tool_input":{"description":"Run probe command and report output","prompt":"Run this as one Bash tool call and report its output verbatim: pwd; echo one > f1; cat f1","subagent_type":"probe-reviewer","run_in_background":false},"tool_use_id":"toolu_01"}';
const unreadableMessage = /mem-pre-tool-use: the hook input could not be read, so this tool call is blocked/;
const invalidJsonProbeInput = '{"agent_type":"probe-reviewer","tool_name":"Bash", broken';

const nono = "'/opt/homebrew/bin/nono' run --allow x -- sh -c 'pwd'";
const hookOutput = (fields: Record<string, unknown>) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } });
const nonoAllowJson = hookOutput({ permissionDecision: "allow", updatedInput: { command: nono } });
const plainAllowJson = hookOutput({ permissionDecision: "allow" });
const rewrittenWithoutNonoJson = hookOutput({ permissionDecision: "allow", updatedInput: { command: "pwd" } });
const denyJson = hookOutput({ permissionDecision: "deny", permissionDecisionReason: "no" });

const unquotedBignumDenyJson = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":123456789012345678901234567890}}';
const quotedBignumDenyJson = hookOutput({ permissionDecision: "deny", permissionDecisionReason: "123456789012345678901234567890" });

type Options = { dir?: string; path?: string; timeout?: number; edit?: (text: string) => string; env?: Record<string, string> };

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
  const env = { ...process.env, USER: "no-such-user", PATH: options.path ?? `${dir}:/usr/bin:/bin`, ...options.env };
  return spawnSync("/bin/bash", ["-p", path], { input: stdin, encoding: "utf8", env, timeout: options.timeout ?? 15000 });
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
  assert.doesNotMatch(result.stderr, /mem-broke/);
  assert.match(result.stderr, /probe-reviewer/);
});

test("a normal call prints mem's deny as the same canonical object with exit 0", () => {
  const result = run(normalInput, printing(denyJson));
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("a normal call with non-JSON mem output exits 0 with a systemMessage and no raw text", () => {
  const result = run(normalInput, "echo not-json-garbage");
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /not a PreToolUse deny/);
  assert.doesNotMatch(result.stdout, /not-json-garbage/);
});

test("a normal call with two JSON objects from mem exits 0 with a systemMessage and no mem output", () => {
  const result = run(normalInput, printing(denyJson, plainAllowJson));
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /not a PreToolUse deny/);
  assert.doesNotMatch(result.stdout, /permissionDecision/);
});

test("a normal call with a deny carrying extra fields prints a rebuilt canonical deny", () => {
  const noisy = JSON.stringify({
    systemMessage: "hi",
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no", updatedInput: { command: "x" } },
  });
  const result = run(normalInput, printing(noisy));
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

const droppedBecauseNotADeny = [
  ["a schema-invalid systemMessage", '{"systemMessage":7}'],
  ["a hookSpecificOutput without hookEventName", JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" } })],
  ["a deny with a non-string reason", hookOutput({ permissionDecision: "deny", permissionDecisionReason: 7 })],
  ["a deny with the wrong hookEventName", JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } })],
  ["an allow", plainAllowJson],
  ["an allow with a nono rewrite", nonoAllowJson],
  ["an empty object", "{}"],
  ["malformed text", "{broken}"],
] as const;

for (const [name, json] of droppedBecauseNotADeny) {
  test(`a normal call with ${name} from mem exits 0 with the fixed warning and no mem output`, () => {
    const result = run(normalInput, printing(json));
    assert.equal(result.status, 0);
    assert.deepEqual(Object.keys(JSON.parse(result.stdout)), ["systemMessage"]);
    assert.match(systemMessageOf(result.stdout), /not a PreToolUse deny/);
    assert.doesNotMatch(result.stdout, /permissionDecision|broken/);
  });
}

test("a normal Bash call with a nono rewrite from mem is not forwarded", () => {
  const bashInput = envelope({ tool_name: "Bash", tool_input: { command: "pwd" } });
  const result = run(bashInput, printing(nonoAllowJson));
  assert.match(systemMessageOf(result.stdout), /not a PreToolUse deny/);
  assert.doesNotMatch(result.stdout, /nono/);
});

test("a normal call with mem output of more than 1 MiB exits 0 with a warning", () => {
  const result = run(normalInput, "head -c 2097152 /dev/zero | tr '\\0' x", { timeout: 30000 });
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /printed more than 1048576 bytes/);
});

test("a probe call with mem output of more than 1 MiB exits 2", () => {
  const result = run(probeInput, "head -c 2097152 /dev/zero | tr '\\0' x", { timeout: 30000 });
  assert.deepEqual([result.status, result.stdout], [2, ""]);
});

test("a normal Write input of about 2 MiB reaches mem whole, so mem's ledger deny is printed", () => {
  const content = `${"x".repeat(1024 * 1024)}${"y".repeat(1024 * 1024)}end`;
  const expected = createHash("sha256").update(content).digest("hex");
  const largeWrite = envelope({ tool_name: "Write", tool_input: { file_path: "/home/u/ledger/entry.md", content } });
  const denyIfWhole = [
    `actual=$(/usr/bin/jq -j '.tool_input.content' | /usr/bin/shasum -a 256 | /usr/bin/cut -d' ' -f1)`,
    `[ "$actual" = '${expected}' ] && printf '%s\\n' '${denyJson}'`,
    "exit 0",
  ].join("\n");
  const result = run(largeWrite, denyIfWhole, { timeout: 30000 });
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("a normal call with a mem that discards 2 MiB on stderr prints nothing on stderr and exits 0", () => {
  const result = run(normalInput, "head -c 2097152 /dev/zero | tr '\\0' x >&2; exit 0", { timeout: 30000 });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
});

test("a normal call with a mem that exits 143 or 142 with no output is a plain failure, not an overflow or a timeout", () => {
  for (const code of [143, 142]) {
    const result = run(normalInput, `exit ${code}`);
    assert.equal(result.status, 0);
    assert.match(systemMessageOf(result.stdout), new RegExp(`failed with exit ${code}`));
    assert.doesNotMatch(result.stdout, /printed more than|did not answer/);
  }
});

test("a normal call with a mem killed by SIGTERM or SIGALRM is a plain signal failure, not an overflow or a timeout", () => {
  for (const [name, number] of [["TERM", 15], ["ALRM", 14]] as const) {
    const result = run(normalInput, `kill -${name} $$\nsleep 5`);
    assert.equal(result.status, 0);
    assert.match(systemMessageOf(result.stdout), new RegExp(`terminated by ${number}`));
    assert.doesNotMatch(result.stdout, /printed more than|did not answer/);
  }
});

test("a probe call with a mem that exits 143 or 142 exits 2 naming the exit code", () => {
  for (const code of [143, 142]) {
    const result = run(probeInput, `exit ${code}`);
    assert.equal(result.status, 2);
    assert.match(result.stderr, new RegExp(`failed with exit ${code}`));
  }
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

test("input holding two JSON objects is blocked for a probe and a normal call", () => {
  for (const input of [`${probeInput}\n${probeInput}`, `${probeInput}${probeInput}`, `${normalInput}\n${normalInput}`]) {
    const result = run(input, printing(nonoAllowJson));
    assert.deepEqual([result.status, result.stdout], [2, ""]);
    assert.match(result.stderr, unreadableMessage);
  }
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

test("invalid JSON is blocked with or without the probe pattern, and mem is not started", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const ran = join(dir, "ran");
  for (const input of [invalidJsonProbeInput, "{broken", ""]) {
    const result = run(input, `touch '${ran}'; exit 0`, { dir });
    assert.deepEqual([result.status, result.stdout], [2, ""]);
    assert.match(result.stderr, unreadableMessage);
  }
  assert.equal(existsSync(ran), false);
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

test("a probe-reviewer-docker call with mem missing exits 2", () => {
  assert.equal(run(dockerProbeInput, null).status, 2);
});

test("a probe-reviewer-docker call with an old mem that prints nothing exits 2 naming the missing sandbox", () => {
  const result = run(dockerProbeInput, "exit 0");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /this mem has no probe sandbox/);
});

test("a probe-reviewer-docker call with a deny from mem is forwarded and its sandboxed rewrite is forwarded", () => {
  const denied = run(dockerProbeInput, printing(denyJson));
  assert.deepEqual([denied.status, denied.stdout], [0, `${denyJson}\n`]);
  const rewritten = run(dockerProbeInput, printing(nonoAllowJson));
  assert.deepEqual([rewritten.status, rewritten.stdout], [0, `${nonoAllowJson}\n`]);
  assert.equal(run(dockerProbeInput, printing(plainAllowJson)).status, 2);
  assert.equal(run(dockerProbeInput, printing(rewrittenWithoutNonoJson)).status, 2);
});

const withoutJq = (text: string) => text.replace("jq_bin=/usr/bin/jq", "jq_bin=/nonexistent/jq");
const failingJq = (text: string) => text.replace("jq_bin=/usr/bin/jq", "jq_bin=/usr/bin/false");
const withoutJqOrPerl = (text: string) => withoutJq(text).replace("perl_bin=/usr/bin/perl", "perl_bin=/nonexistent/perl");

const parserFallbacks = [
  ["without jq", withoutJq],
  ["with a jq that fails", failingJq],
] as const;

for (const [label, edit] of parserFallbacks) {
  test(`${label} a probe call is classified by the perl parser, so mem's deny and sandboxed rewrite are forwarded rebuilt`, () => {
    assert.deepEqual([run(probeInput, printing(denyJson), { edit }).status, run(probeInput, printing(denyJson), { edit }).stdout], [0, `${denyJson}\n`]);
    assert.equal(run(probeInput, printing(nonoAllowJson), { edit }).stdout, `${nonoAllowJson}\n`);
    assert.equal(run(probeInput, printing(plainAllowJson), { edit }).status, 2);
    assert.equal(run(probeInput, printing(rewrittenWithoutNonoJson), { edit }).status, 2);
    assert.equal(run(probeReadInput, printing(nonoAllowJson), { edit }).status, 2);
  });

  test(`${label} a probe call with mem missing exits 2`, () => {
    assert.equal(run(probeInput, null, { edit }).status, 2);
  });

  test(`${label} a probe-reviewer-docker call is guarded: mem missing or old exits 2, a deny is forwarded`, () => {
    assert.equal(run(dockerProbeInput, null, { edit }).status, 2);
    assert.equal(run(dockerProbeInput, "exit 0", { edit }).status, 2);
    const denied = run(dockerProbeInput, printing(denyJson), { edit });
    assert.deepEqual([denied.status, denied.stdout], [0, `${denyJson}\n`]);
    assert.equal(run(dockerProbeInput, printing(nonoAllowJson), { edit }).stdout, `${nonoAllowJson}\n`);
    assert.equal(run(dockerProbeInput, printing(plainAllowJson), { edit }).status, 2);
  });

  test(`${label} a probe SubagentHandback exits 0 silently and mem is not started`, () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
    const ran = join(dir, "ran");
    const result = run(handbackInput, `touch '${ran}'; exit 1`, { dir, edit });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
    assert.equal(existsSync(ran), false);
  });

  test(`${label} a normal call's ledger deny from mem is forwarded rebuilt and mem gets the stdin unchanged`, () => {
    const recorded = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
    const stdinFile = join(recorded, "stdin.json");
    const noisy = JSON.stringify({
      systemMessage: "hi",
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no", updatedInput: { command: "x" } },
    });
    const result = run(normalInput, `cat > '${stdinFile}'\n${printing(noisy)}`, { dir: recorded, edit });
    assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
    assert.equal(readFileSync(stdinFile, "utf8"), normalInput);
  });

  test(`${label} a normal call with a deny whose reason holds quotes and non-ASCII text is forwarded intact`, () => {
    const reason = 'no "quotes", back\\slash, new\nline, caf\u00e9 \u2603';
    const json = hookOutput({ permissionDecision: "deny", permissionDecisionReason: reason });
    const result = run(normalInput, printing(json), { edit });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), JSON.parse(json));
  });

  const droppedWithoutJq = [
    ...droppedBecauseNotADeny,
    ["two objects", `${denyJson}\n${denyJson}`],
  ] as const;
  for (const [name, json] of droppedWithoutJq) {
    test(`${label} a normal call with ${name} from mem gets the fixed warning and no mem output`, () => {
      const result = run(normalInput, printing(json), { edit });
      assert.equal(result.status, 0);
      assert.deepEqual(Object.keys(JSON.parse(result.stdout)), ["systemMessage"]);
      assert.match(systemMessageOf(result.stdout), /not a PreToolUse deny/);
      assert.doesNotMatch(result.stdout, /permissionDecision|broken/);
    });
  }

  test(`${label} a probe call with a schema-invalid answer exits 2`, () => {
    for (const [, json] of droppedBecauseNotADeny) {
      if (json === plainAllowJson || json === nonoAllowJson) continue;
      assert.deepEqual([run(probeInput, printing(json), { edit }).status, run(probeInput, printing(json), { edit }).stdout], [2, ""]);
    }
  });

  test(`${label} the captured main-session Agent launch naming probe-reviewer is not a probe`, () => {
    const result = run(mainSessionAgentLaunchInput, null, { edit });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
    const denied = run(mainSessionAgentLaunchInput, printing(denyJson), { edit });
    assert.deepEqual([denied.status, denied.stdout], [0, `${denyJson}\n`]);
  });

  test(`${label} a nested agent_type probe-reviewer is not a probe`, () => {
    assert.deepEqual([run(nestedProbeInput, null, { edit }).status, run(nestedProbeInput, null, { edit }).stderr], [0, ""]);
    assert.equal(run(nestedProbeInput, printing(denyJson), { edit }).stdout, `${denyJson}\n`);
  });

  test(`${label} an escaped key, an escaped value and both together make a probe`, () => {
    for (const input of [escapedKeyProbeInput, escapedValueProbeInput, escapedKeyAndValueProbeInput]) {
      assert.equal(run(input, null, { edit }).status, 2);
      assert.equal(run(input, printing(plainAllowJson), { edit }).status, 2);
      assert.equal(run(input, printing(nonoAllowJson), { edit }).stdout, `${nonoAllowJson}\n`);
      assert.equal(run(input, printing(denyJson), { edit }).stdout, `${denyJson}\n`);
    }
  });

  test(`${label} a non-string agent_type or tool_name is not a probe, Bash or handback`, () => {
    for (const agentType of [["probe-reviewer"], { name: "probe-reviewer" }, 7, true, null]) {
      const input = envelope({ tool_name: "Bash", agent_type: agentType, tool_input: { command: "pwd" } });
      assert.deepEqual([run(input, null, { edit }).status], [0]);
    }
    for (const toolName of ["Bash ", "Bash\nX", ["Bash"], 7]) {
      const input = envelope({ tool_name: toolName, agent_type: "probe-reviewer", tool_input: { command: "pwd" } });
      assert.equal(run(input, printing(nonoAllowJson), { edit }).status, 2);
    }
    const numericHandback = envelope({ tool_name: 7, agent_type: "probe-reviewer" });
    assert.equal(run(numericHandback, "exit 0", { edit }).status, 2);
  });

  test(`${label} invalid JSON and two JSON objects are blocked and mem is not started`, () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
    const ran = join(dir, "ran");
    for (const input of [invalidJsonProbeInput, "{broken", `${probeInput}${probeInput}`, `${normalInput}\n${normalInput}`]) {
      const result = run(input, `touch '${ran}'; ${printing(nonoAllowJson)}`, { dir, edit });
      assert.deepEqual([result.status, result.stdout], [2, ""]);
      assert.match(result.stderr, unreadableMessage);
    }
    assert.equal(existsSync(ran), false);
  });

  test(`${label} an unquoted 30-digit permissionDecisionReason is not a string, so it is warned and not forwarded as a deny`, () => {
    const normal = run(normalInput, printing(unquotedBignumDenyJson), { edit });
    assert.equal(normal.status, 0);
    assert.match(systemMessageOf(normal.stdout), /not a PreToolUse deny/);
    assert.doesNotMatch(normal.stdout, /permissionDecision/);
    assert.deepEqual([run(probeInput, printing(unquotedBignumDenyJson), { edit }).status], [2]);
  });

  test(`${label} the same 30 digits in a quoted permissionDecisionReason are forwarded as a deny`, () => {
    const result = run(normalInput, printing(quotedBignumDenyJson), { edit });
    assert.deepEqual([result.status, result.stdout], [0, `${quotedBignumDenyJson}\n`]);
  });

  test(`${label} a normal call with empty mem output exits 0 silently`, () => {
    const result = run(normalInput, "exit 0", { edit });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  });
}

test("with neither jq nor perl every call exits 2 and nothing reaches mem", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const ran = join(dir, "ran");
  for (const input of [probeInput, escapedKeyProbeInput, normalInput]) {
    const result = run(input, `touch '${ran}'; exit 0`, { dir, edit: withoutJqOrPerl });
    assert.equal(result.status, 2);
    assert.match(result.stderr, unreadableMessage);
  }
  assert.equal(existsSync(ran), false);
});

test("with jq and perl present, a normal call that mentions probe-reviewer only in tool_input is a normal call", () => {
  assert.deepEqual([run(mainSessionAgentLaunchInput, null).status, run(mainSessionAgentLaunchInput, printing(denyJson)).stdout], [0, `${denyJson}\n`]);
});

test("with jq an unquoted 30-digit permissionDecisionReason is warned and the quoted one is forwarded", () => {
  const unquoted = run(normalInput, printing(unquotedBignumDenyJson));
  assert.equal(unquoted.status, 0);
  assert.match(systemMessageOf(unquoted.stdout), /not a PreToolUse deny/);
  const quoted = run(normalInput, printing(quotedBignumDenyJson));
  assert.deepEqual([quoted.status, quoted.stdout], [0, `${quotedBignumDenyJson}\n`]);
});

test("an escaped value probe call is a probe with jq", () => {
  assert.equal(run(escapedValueProbeInput, null).status, 2);
  assert.equal(run(escapedKeyAndValueProbeInput, printing(nonoAllowJson)).stdout, `${nonoAllowJson}\n`);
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
  assert.match(result.stderr, /did not answer within the 20s hook budget/);
});

test("a normal call with a mem that answers after the deadline exits 0 with a systemMessage", () => {
  const result = run(normalInput, "exec sleep 25", { timeout: 40000 });
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /did not answer within the 20s hook budget/);
});

function slowChildMem(marker: string) {
  return `sleep ${marker} &\nwait`;
}

function leftoverSleeps(marker: string) {
  return spawnSync("/usr/bin/pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8", timeout: 5000 }).stdout.trim();
}

function settledLeftoverSleeps(marker: string) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (leftoverSleeps(marker) === "") return "";
    spawnSync("/bin/sleep", ["0.1"], { timeout: 5000 });
  }
  return leftoverSleeps(marker);
}

test("a normal call with a mem whose background child holds stdout returns a warning in under 25 s and leaves no process", () => {
  const marker = `45.${Date.now()}1`;
  const started = Date.now();
  const result = run(normalInput, slowChildMem(marker), { timeout: 40000 });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /did not answer within the 20s hook budget/);
  assert.ok(elapsed < 25000, `took ${elapsed} ms`);
  assert.equal(settledLeftoverSleeps(marker), "");
});

test("a probe call with a mem whose background child holds stdout exits 2 in under 25 s and leaves no process", () => {
  const marker = `45.${Date.now()}2`;
  const started = Date.now();
  const result = run(probeInput, slowChildMem(marker), { timeout: 40000 });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 2);
  assert.match(result.stderr, /did not answer within the 20s hook budget/);
  assert.ok(elapsed < 25000, `took ${elapsed} ms`);
  assert.equal(settledLeftoverSleeps(marker), "");
});

test("a mem that exits leaving a background child holding stdout still returns promptly and leaves no process", () => {
  const marker = `45.${Date.now()}3`;
  const started = Date.now();
  const result = run(normalInput, `sleep ${marker} &\nexit 0`, { timeout: 40000 });
  assert.deepEqual([result.status, result.stdout], [0, ""]);
  assert.ok(Date.now() - started < 10000);
  assert.equal(settledLeftoverSleeps(marker), "");
});

type Streamed = { status: number | null; stdout: string; stderr: string; elapsed: number };

function runWithOpenStdin(chunks: { delay: number; data: string }[], endAfter: number | null, fakeMem: string | null, options: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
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
  const env = { ...process.env, USER: "no-such-user", PATH: `${dir}:/usr/bin:/bin` };
  return new Promise<Streamed>((resolve, reject) => {
    const started = Date.now();
    const child = spawn("/bin/bash", ["-p", path], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
    child.stdin.on("error", () => {});
    const guard = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("the wrapper did not exit within 40 s"));
    }, 40000);
    child.on("close", (status) => {
      clearTimeout(guard);
      resolve({ status, stdout, stderr, elapsed: Date.now() - started });
    });
    for (const chunk of chunks) setTimeout(() => child.stdin.write(chunk.data), chunk.delay);
    if (endAfter !== null) setTimeout(() => child.stdin.end(), endAfter);
  });
}

test("a normal and a probe call whose stdin never closes with a partial object are blocked within the one 20 s budget", async () => {
  const [normal, probe] = await Promise.all([
    runWithOpenStdin([{ delay: 0, data: '{"hook_event_name":"PreToolUse","tool_name":"Read",' }], null, "exit 0"),
    runWithOpenStdin([{ delay: 0, data: '{"hook_event_name":"PreToolUse","tool_name":"Bash","agent_type":"probe-reviewer",' }], null, "exit 0"),
  ]);
  assert.deepEqual([normal.status, normal.stdout], [2, ""]);
  assert.match(normal.stderr, unreadableMessage);
  assert.ok(normal.elapsed < 25000, `took ${normal.elapsed} ms`);
  assert.ok(normal.elapsed >= 15000, `took ${normal.elapsed} ms`);
  assert.deepEqual([probe.status, probe.stdout], [2, ""]);
  assert.match(probe.stderr, unreadableMessage);
  assert.ok(probe.elapsed < 25000, `took ${probe.elapsed} ms`);
});

test("a stdin that completes late but in time is read whole and mem's deny is forwarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const recorded = join(dir, "stdin.json");
  const half = Math.floor(normalInput.length / 2);
  const result = await runWithOpenStdin(
    [
      { delay: 0, data: normalInput.slice(0, half) },
      { delay: 2000, data: normalInput.slice(half) },
    ],
    2100,
    `cat > '${recorded}'\n${printing(denyJson)}`,
  );
  assert.deepEqual([result.status, result.stdout], [0, `${denyJson}\n`]);
});

test("the 20 s budget is shared: a stdin that closes late leaves mem only the rest of the budget", async () => {
  const edit = (text: string) => text.replace("total_budget=20", "total_budget=8");
  const result = await runWithOpenStdin([{ delay: 0, data: normalInput }], 3000, "exec sleep 25", { edit });
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /did not answer within the 8s hook budget/);
  assert.ok(result.elapsed < 8000, `took ${result.elapsed} ms`);
});

test("a probe call whose stdin closes late is blocked at the shared budget when mem hangs", async () => {
  const edit = (text: string) => text.replace("total_budget=20", "total_budget=8");
  const result = await runWithOpenStdin([{ delay: 0, data: probeInput }], 3000, "exec sleep 25", { edit });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /did not answer within the 8s hook budget/);
  assert.ok(result.elapsed < 8000, `took ${result.elapsed} ms`);
});

type HookEntry = { matcher: string; hooks: { type: string; command: string; timeout: number; onFailure: string }[] };

const claudeDir = join(import.meta.dirname, "..");
const userSettings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8")) as { hooks: { PreToolUse: HookEntry[] } };
const managedSettingsTemplate = readFileSync(join(claudeDir, "managed-settings.json"), "utf8");
const managedSettings = JSON.parse(managedSettingsTemplate) as { hooks: { PreToolUse: HookEntry[] } };
const storeScriptPath = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-mem-pre-tool-use.sh";
const guardsStorePath = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-source";
const builtManagedSettings = JSON.parse(managedSettingsTemplate.replaceAll("@memPreToolUseScript@", storeScriptPath).replaceAll("@claudeGuardsStore@", guardsStorePath)) as { hooks: { PreToolUse: HookEntry[] } };
const guardCommand = (name: string) => `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "${guardsStorePath}/programs/claude/hooks/${name}"`;
const settingsCommand = managedSettings.hooks.PreToolUse[0].hooks[0].command;

function runSettingsCommand(stdin: string, fakeMem: string, startupEnv: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const installedScript = join(dir, "store-mem-pre-tool-use.sh");
  writeFileSync(installedScript, readFileSync(script));
  writeFileSync(join(dir, "mem"), `#!/bin/sh\n${fakeMem}\n`);
  chmodSync(join(dir, "mem"), 0o755);
  const banner = join(dir, "banner.sh");
  writeFileSync(banner, "echo STARTUP-BANNER\n");
  const env = { ...process.env, HOME: home, USER: "no-such-user", PATH: `${dir}:/usr/bin:/bin`, BASH_ENV: banner, ENV: banner, SHELLOPTS: "errexit", ...startupEnv };
  return { result: spawnSync("/bin/sh", ["-c", settingsCommand.replace("@memPreToolUseScript@", installedScript)], { input: stdin, encoding: "utf8", env, timeout: 15000 }), dir };
}

test("the user settings no longer carry the probe wrapper entry", () => {
  const commands = userSettings.hooks.PreToolUse.flatMap((entry) => entry.hooks.map((hook) => hook.command));
  assert.deepEqual(commands.filter((command) => command.includes("mem-pre-tool-use")), []);
  assert.deepEqual(commands.filter((command) => /no-comments|secret-files|permission-gate/.test(command)), []);
  assert.equal(commands.length, 2);
});

test("the managed settings parse and hold the probe wrapper and the three guard PreToolUse entries", () => {
  assert.deepEqual(Object.keys(managedSettings), ["hooks"]);
  assert.deepEqual(Object.keys(managedSettings.hooks), ["PreToolUse"]);
  assert.deepEqual(builtManagedSettings, {
    hooks: {
      PreToolUse: [
        {
          matcher: "^(?!SubagentHandback$)",
          hooks: [{ type: "command", command: `/bin/bash -p ${storeScriptPath}`, timeout: 30, onFailure: "block" }],
        },
        {
          matcher: "Edit|Write|MultiEdit",
          hooks: [{ type: "command", command: guardCommand("no-comments.ts") }],
        },
        {
          matcher: "Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|Bash",
          hooks: [{ type: "command", command: guardCommand("secret-files.ts"), timeout: 10 }],
        },
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: guardCommand("permission-gate.ts") }],
        },
      ],
    },
  });
});

test("the managed command starts the wrapper in privileged mode from a Nix store path", () => {
  assert.equal(settingsCommand, "/bin/bash -p @memPreToolUseScript@");
  assert.match(builtManagedSettings.hooks.PreToolUse[0].hooks[0].command, /^\/bin\/bash -p \/nix\/store\/[0-9a-z]{32}-mem-pre-tool-use\.sh$/);
});

test("without -p the same BASH_ENV banner would corrupt the output, so the next tests have teeth", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const banner = join(dir, "banner.sh");
  writeFileSync(banner, "echo STARTUP-BANNER\n");
  const result = spawnSync("/bin/bash", ["-c", "echo body"], { encoding: "utf8", env: { ...process.env, BASH_ENV: banner }, timeout: 5000 });
  assert.equal(result.stdout, "STARTUP-BANNER\nbody\n");
});

test("the settings command keeps a probe's exact canonical rewrite with BASH_ENV printing a banner and SHELLOPTS=errexit", () => {
  const { result } = runSettingsCommand(probeInput, printing(nonoAllowJson), {});
  assert.deepEqual([result.status, result.stdout], [0, `${nonoAllowJson}\n`]);
});

test("the settings command gives a normal mem failure exit 0 and exactly one systemMessage under the same startup environment", () => {
  const { result } = runSettingsCommand(normalInput, "echo broke >&2; exit 3", {});
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /failed with exit 3/);
});

test("the settings command blocks a probe on a mem failure under the same startup environment", () => {
  const { result } = runSettingsCommand(probeInput, "exit 3", {});
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
});

function fakeJq(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  writeFileSync(join(dir, "fake-jq"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "fake-jq"), 0o755);
  const edit = (text: string) => text.replace("jq_bin=/usr/bin/jq", `jq_bin=${dir}/fake-jq`).replace("total_budget=20", "total_budget=8");
  return { dir, edit };
}

function timed<T>(action: () => T) {
  const started = Date.now();
  const value = action();
  return { value, elapsed: Date.now() - started };
}

const sleepingInputJq = 'case "$*" in *--argjson*) exec /usr/bin/jq "$@" ;; esac\nexec /bin/sleep 60';
const budgetWithTolerance = 8000 + 2000;

test("a sleeping input jq leaves JSON::PP its own slice: every fixture is classified by JSON::PP within the 8 s budget plus 2 s tolerance", () => {
  const { dir, edit } = fakeJq(sleepingInputJq);
  const ran = join(dir, "ran");
  const mem = `touch '${ran}'; ${printing(nonoAllowJson)}`;
  const escapedProbe = timed(() => run(escapedValueProbeInput, mem, { dir, edit, timeout: 40000 }));
  assert.deepEqual([escapedProbe.value.status, escapedProbe.value.stdout], [0, `${nonoAllowJson}\n`]);
  assert.ok(escapedProbe.elapsed < budgetWithTolerance, `took ${escapedProbe.elapsed} ms`);
  assert.equal(run(escapedValueProbeInput, "exit 0", { dir, edit, timeout: 40000 }).status, 2);
  const literalProbe = timed(() => run(probeInput, "exit 0", { dir, edit, timeout: 40000 }));
  assert.equal(literalProbe.value.status, 2);
  assert.ok(literalProbe.elapsed < budgetWithTolerance, `took ${literalProbe.elapsed} ms`);
  const launch = timed(() => run(mainSessionAgentLaunchInput, printing(denyJson), { dir, edit, timeout: 40000 }));
  assert.deepEqual([launch.value.status, launch.value.stdout], [0, `${denyJson}\n`]);
  assert.ok(launch.elapsed < budgetWithTolerance, `took ${launch.elapsed} ms`);
  const normal = timed(() => run(normalInput, "exit 0", { dir, edit, timeout: 40000 }));
  assert.deepEqual([normal.value.status, normal.value.stdout], [0, ""]);
  assert.ok(normal.elapsed < budgetWithTolerance, `took ${normal.elapsed} ms`);
});

test("a sleeping input jq and an open stdin: the escaped-value probe exits 2 and the main-session Agent launch exits 0 with a warning, mem never run, within the 8 s budget plus 2 s tolerance", async () => {
  const { dir, edit } = fakeJq(sleepingInputJq);
  const ran = join(dir, "ran");
  const [probe, launch] = await Promise.all([
    runWithOpenStdin([{ delay: 0, data: escapedValueProbeInput }], null, `touch '${ran}'; ${printing(nonoAllowJson)}`, { edit }),
    runWithOpenStdin([{ delay: 0, data: mainSessionAgentLaunchInput }], null, `touch '${ran}'; ${printing(denyJson)}`, { edit }),
  ]);
  assert.equal(probe.status, 2);
  assert.equal(probe.stdout, "");
  assert.ok(probe.elapsed < budgetWithTolerance, `took ${probe.elapsed} ms`);
  assert.equal(launch.status, 0);
  assert.match(systemMessageOf(launch.stdout), /not complete within the 8s hook budget/);
  assert.doesNotMatch(launch.stdout, /permissionDecision/);
  assert.ok(launch.elapsed < budgetWithTolerance, `took ${launch.elapsed} ms`);
  assert.equal(existsSync(ran), false);
});

test("when the input jq and JSON::PP both time out the verdict is unknown: every call exits 2 and mem never runs, within the 8 s budget plus 2 s tolerance", () => {
  const { dir, edit: jqEdit } = fakeJq(sleepingInputJq);
  const edit = (text: string) => jqEdit(text).replace("my ($mode, $rewrite) = @ARGV;", "sleep 60;");
  const ran = join(dir, "ran");
  const probe = timed(() => run(probeInput, `touch '${ran}'; exit 0`, { dir, edit, timeout: 40000 }));
  assert.equal(probe.value.status, 2);
  assert.ok(probe.elapsed < budgetWithTolerance, `took ${probe.elapsed} ms`);
  const escaped = timed(() => run(escapedValueProbeInput, `touch '${ran}'; exit 0`, { dir, edit, timeout: 40000 }));
  assert.equal(escaped.value.status, 2);
  assert.match(escaped.value.stderr, unreadableMessage);
  assert.ok(escaped.elapsed < budgetWithTolerance, `took ${escaped.elapsed} ms`);
  assert.equal(existsSync(ran), false);
});

test("input that arrives after the jq cutoff and that JSON::PP rejects is blocked for a probe and a normal call", async () => {
  const edit = (text: string) => text.replace("total_budget=20", "total_budget=8");
  const unpairedLowSurrogate = (fields: Record<string, unknown>) => JSON.stringify(fields).replace(/\}$/, ',"note":"\\udc00"}');
  const lateProbe = unpairedLowSurrogate({ hook_event_name: "PreToolUse", tool_name: "Bash", agent_type: "probe-reviewer", tool_input: { command: "pwd" } });
  const lateNormal = unpairedLowSurrogate({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/tmp/x" } });
  assert.equal(spawnSync("/usr/bin/jq", ["-e", ".note"], { input: lateProbe }).status, 0);
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const ran = join(dir, "ran");
  const mem = `touch '${ran}'; ${printing(nonoAllowJson)}`;
  const [probe, normal] = await Promise.all([
    runWithOpenStdin([{ delay: 0, data: lateProbe }], 3750, mem, { edit }),
    runWithOpenStdin([{ delay: 0, data: lateNormal }], 3750, mem, { edit }),
  ]);
  for (const result of [probe, normal]) {
    assert.deepEqual([result.status, result.stdout], [2, ""]);
    assert.match(result.stderr, unreadableMessage);
  }
  assert.equal(existsSync(ran), false);
});

test("a probe rewrite must start with a quoted absolute nono path: a relative path is rejected, an absolute one accepted", () => {
  const relative = hookOutput({ permissionDecision: "allow", updatedInput: { command: "'tools/nono' run --allow x -- sh -c 'pwd'" } });
  const rootLevel = hookOutput({ permissionDecision: "allow", updatedInput: { command: "'/nono' run x" } });
  for (const edit of [(text: string) => text, ...parserFallbacks.map(([, fallback]) => fallback)]) {
    assert.deepEqual([run(probeInput, printing(relative), { edit }).status, run(probeInput, printing(relative), { edit }).stdout], [2, ""]);
    assert.equal(run(probeInput, printing(nonoAllowJson), { edit }).stdout, `${nonoAllowJson}\n`);
    assert.equal(run(probeInput, printing(rootLevel), { edit }).stdout, `${rootLevel}\n`);
  }
});

test("malformed input is blocked as unreadable", () => {
  const result = run("{broken", "exit 0");
  assert.equal(result.status, 2);
  assert.match(result.stderr, unreadableMessage);
});

test("a slow output parser is cut at the deadline: a probe call exits 2, a normal call exits 0 with a warning, both before 30 s", () => {
  const { dir, edit } = fakeJq('case "$*" in *--argjson*) exec /bin/sleep 60 ;; esac\nexec /usr/bin/jq "$@"');
  const probe = timed(() => run(probeInput, printing(nonoAllowJson), { dir, edit, timeout: 40000 }));
  assert.deepEqual([probe.value.status, probe.value.stdout], [2, ""]);
  assert.ok(probe.elapsed < 30000, `took ${probe.elapsed} ms`);
  const normal = timed(() => run(normalInput, printing(denyJson), { dir, edit, timeout: 40000 }));
  assert.equal(normal.value.status, 0);
  assert.match(systemMessageOf(normal.value.stdout), /not a PreToolUse deny/);
  assert.doesNotMatch(normal.value.stdout, /permissionDecision/);
  assert.ok(normal.elapsed < 30000, `took ${normal.elapsed} ms`);
});

test("a reader that dies after reading the input blocks a probe and a normal call", () => {
  const edit = (text: string) => text.replace("exit 0 if $got == 0;", 'die "reader broke" if $got == 0;');
  for (const input of [probeInput, normalInput]) {
    const result = run(input, printing(nonoAllowJson), { edit });
    assert.deepEqual([result.status, result.stdout], [2, ""]);
    assert.match(result.stderr, unreadableMessage);
  }
});

test("a reader that fails before reading anything blocks the call and mem is not started", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const ran = join(dir, "ran");
  const edit = (text: string) => text.replace("my $window = shift @ARGV;", 'die "reader broke";');
  const result = run(normalInput, `touch '${ran}'; exit 0`, { dir, edit });
  assert.equal(result.status, 2);
  assert.match(result.stderr, unreadableMessage);
  assert.equal(existsSync(ran), false);
});

test("an open stdin holding one complete event is classified at the deadline: the escaped-value probe exits 2 and the main-session Agent launch exits 0 with a warning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-pre-tool-use-"));
  const ran = join(dir, "ran");
  const edit = (text: string) => text.replace("total_budget=20", "total_budget=8");
  const [probe, normal] = await Promise.all([
    runWithOpenStdin([{ delay: 0, data: escapedValueProbeInput }], null, `touch '${ran}'; ${printing(nonoAllowJson)}`, { edit }),
    runWithOpenStdin([{ delay: 0, data: mainSessionAgentLaunchInput }], null, `touch '${ran}'; ${printing(denyJson)}`, { edit }),
  ]);
  assert.equal(probe.status, 2);
  assert.equal(probe.stdout, "");
  assert.match(probe.stderr, /not complete within the 8s hook budget/);
  assert.equal(normal.status, 0);
  assert.match(systemMessageOf(normal.stdout), /not complete within the 8s hook budget/);
  assert.doesNotMatch(normal.stdout, /permissionDecision/);
  assert.equal(existsSync(ran), false);
});

test("with perl unavailable an open stdin is read with a bounded loop: a probe prefix and a normal prefix both exit 2, before 30 s", async () => {
  const edit = (text: string) => text.replace("perl_bin=/usr/bin/perl", "perl_bin=/nonexistent/perl");
  const [normal, probe] = await Promise.all([
    runWithOpenStdin([{ delay: 0, data: '{"hook_event_name":"PreToolUse","tool_name":"Read",' }], null, "exit 0", { edit }),
    runWithOpenStdin([{ delay: 0, data: '{"hook_event_name":"PreToolUse","tool_name":"Bash","agent_type":"probe-reviewer",' }], null, "exit 0", { edit }),
  ]);
  assert.deepEqual([normal.status, normal.stdout], [2, ""]);
  assert.match(normal.stderr, unreadableMessage);
  assert.ok(normal.elapsed < 30000, `took ${normal.elapsed} ms`);
  assert.deepEqual([probe.status, probe.stdout], [2, ""]);
  assert.match(probe.stderr, unreadableMessage);
  assert.ok(probe.elapsed < 30000, `took ${probe.elapsed} ms`);
});

test("with perl unavailable a stdin that closes is read whole, and a normal call is warned about the missing perl", () => {
  const edit = (text: string) => text.replace("perl_bin=/usr/bin/perl", "perl_bin=/nonexistent/perl");
  const result = run(`${normalInput}\n`, "exit 0", { edit });
  assert.equal(result.status, 0);
  assert.match(systemMessageOf(result.stdout), /perl is missing/);
  assert.equal(run(probeInput, "exit 0", { edit }).status, 2);
});

test("the settings command keeps the exact rewrite and deny with PERL_UNICODE=I and PERL5OPT, PERL5LIB, PERLLIB and PERL5DB set to junk", () => {
  const junk = { PERL_UNICODE: "I", PERL5OPT: "-MNoSuchModuleXyz -Mstrict", PERL5LIB: "/nonexistent/lib", PERLLIB: "/nonexistent/lib", PERL5DB: "BEGIN { die 1 }" };
  const probe = runSettingsCommand(probeInput, printing(nonoAllowJson), junk).result;
  assert.deepEqual([probe.status, probe.stdout], [0, `${nonoAllowJson}\n`]);
  const unicodeProbe = runSettingsCommand(envelope({ tool_name: "Bash", agent_type: "probe-reviewer", tool_input: { command: "echo caf\u00e9 \u2603" } }), printing(nonoAllowJson), junk).result;
  assert.deepEqual([unicodeProbe.status, unicodeProbe.stdout], [0, `${nonoAllowJson}\n`]);
  const normal = runSettingsCommand(normalInput, printing(denyJson), junk).result;
  assert.deepEqual([normal.status, normal.stdout], [0, `${denyJson}\n`]);
  const blocked = runSettingsCommand(probeInput, "exit 3", junk).result;
  assert.deepEqual([blocked.status, blocked.stdout], [2, ""]);
});

const perlioDefault = { PERLIO: ":unix:perlio:utf8" };

test("the settings command keeps a probe verdict with PERLIO=:unix:perlio:utf8 for the escaped-value probe", () => {
  const rewritten = runSettingsCommand(escapedValueProbeInput, printing(nonoAllowJson), perlioDefault).result;
  assert.deepEqual([rewritten.status, rewritten.stdout], [0, `${nonoAllowJson}\n`]);
  const blocked = runSettingsCommand(escapedValueProbeInput, "exit 3", perlioDefault).result;
  assert.deepEqual([blocked.status, blocked.stdout], [2, ""]);
  const dockerBlocked = runSettingsCommand(dockerProbeInput, "exit 0", perlioDefault).result;
  assert.deepEqual([dockerBlocked.status, dockerBlocked.stdout], [2, ""]);
});

test("the settings command forwards a non-ASCII deny reason byte for byte with PERLIO=:unix:perlio:utf8", () => {
  const json = hookOutput({ permissionDecision: "deny", permissionDecisionReason: "no caf\u00e9 \u2603 \u{1F512}" });
  const result = runSettingsCommand(normalInput, printing(json), perlioDefault).result;
  assert.deepEqual([result.status, result.stdout], [0, `${json}\n`]);
});

for (const [label, edit] of parserFallbacks) {
  test(`${label} with PERLIO=:unix:perlio:utf8 the escaped-value probe is a probe and a non-ASCII deny is forwarded byte for byte`, () => {
    const rewritten = run(escapedValueProbeInput, printing(nonoAllowJson), { edit, env: perlioDefault });
    assert.deepEqual([rewritten.status, rewritten.stdout], [0, `${nonoAllowJson}\n`]);
    assert.equal(run(escapedValueProbeInput, "exit 0", { edit, env: perlioDefault }).status, 2);
    const json = hookOutput({ permissionDecision: "deny", permissionDecisionReason: "no caf\u00e9 \u2603 \u{1F512}" });
    const denied = run(normalInput, printing(json), { edit, env: perlioDefault });
    assert.deepEqual([denied.status, denied.stdout], [0, `${json}\n`]);
  });
}
