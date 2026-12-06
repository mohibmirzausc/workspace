import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { permissionGate } from "./permission-gate.ts";

const entry = join(import.meta.dirname, "permission-gate.ts");
const bash = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });

const fixedCheckout = join(homedir(), ".pi", "agent", "git", "github.com", "mechanical-orchard", "pi-guardrails");
const realCheckout = process.env.PERMISSION_GATE_TEST_CHECKOUT || fixedCheckout;
const driverDir = mkdtempSync(join(tmpdir(), "claude-permission-gate-driver-"));
const driver = join(driverDir, "driver.ts");
writeFileSync(driver, `import { runHook } from ${JSON.stringify(pathToFileURL(entry).href)};\nawait runHook(process.argv[2]);\n`);

function spawnNode(args: string[], stdin: string, env: Record<string, string>) {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.CLAUDE_PERMISSION_GATE;
  return spawnSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", ...args], { input: stdin, encoding: "utf8", env: { ...base, ...env } });
}

function runEntry(stdin: string, env: Record<string, string> = {}) {
  return spawnNode([entry], stdin, env);
}

function runWithCheckout(checkout: string, stdin: string, env: Record<string, string> = {}) {
  return spawnNode([driver, checkout], stdin, env);
}

function askReason(stdout: string) {
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, "PreToolUse");
  assert.equal(out.permissionDecision, "ask");
  return out.permissionDecisionReason as string;
}

const dangerous: [string, string][] = [
  ["rm -rf /tmp/x", "recursive force delete"],
  ["rm -fr x", "recursive force delete"],
  ["rm -r -f x", "recursive force delete"],
  ["sudo ls", "superuser command"],
  ["ls && sudo rm -rf /", "superuser command"],
];

test("dangerous commands ask, naming the pi-guardrails rule", () => {
  for (const [command, description] of dangerous) {
    const run = runWithCheckout(realCheckout, bash(command));
    assert.deepEqual([command, run.status, run.stderr], [command, 0, ""]);
    assert.equal(askReason(run.stdout), `Dangerous command: ${description} (pi-guardrails)`, command);
  }
});

test("the real entry reads the fixed checkout under HOME", { skip: !existsSync(fixedCheckout) }, () => {
  const run = runEntry(bash("rm -rf /tmp/x"));
  assert.deepEqual([run.status, run.stderr], [0, ""]);
  assert.equal(askReason(run.stdout), "Dangerous command: recursive force delete (pi-guardrails)");
});

test("an inherited CLAUDE_PERMISSION_GATE_GUARDRAILS_DIR does not choose the code the entry imports", () => {
  const dir = stubCheckout("stub-me", "stub rule");
  const run = runEntry(bash("stub-me"), { CLAUDE_PERMISSION_GATE_GUARDRAILS_DIR: dir });
  assert.doesNotMatch(run.stdout, /stub rule/);
});

test("the exported function returns the same decision as the entry", async () => {
  const out = await permissionGate(bash("rm -rf /tmp/x"), {}, realCheckout);
  assert.equal(askReason(out!), "Dangerous command: recursive force delete (pi-guardrails)");
});

test("a quoted rm -rf that is only an argument to echo passes, as pi-guardrails decides", () => {
  const run = runWithCheckout(realCheckout, bash('echo "rm -rf"'));
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("a clean command passes", () => {
  const run = runWithCheckout(realCheckout, bash("ls -la"));
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("a non-Bash tool passes without loading the checkout", () => {
  const stdin = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { command: "sudo ls" } });
  const run = runWithCheckout("/nonexistent", stdin);
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("CLAUDE_PERMISSION_GATE=0 turns it off", () => {
  const run = runWithCheckout(realCheckout, bash("rm -rf /tmp/x"), { CLAUDE_PERMISSION_GATE: "0" });
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("a Bash input with no command string passes", () => {
  const run = runWithCheckout(realCheckout, JSON.stringify({ tool_name: "Bash", tool_input: {} }));
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("malformed JSON and empty stdin fail open with a one-line stderr warning", () => {
  for (const stdin of ["not json", ""]) {
    const run = runWithCheckout(realCheckout, stdin);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^permission-gate: skipped, command allowed \(.+\)\n$/);
  }
});

test("a missing checkout fails open with a one-line stderr warning", () => {
  const run = runWithCheckout(join(tmpdir(), "no-such-guardrails-checkout"), bash("rm -rf /tmp/x"));
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /^permission-gate: skipped, command allowed \(Cannot find module .*no-such-guardrails-checkout.*\)\n$/);
});

test("a checkout whose module throws fails open", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-permission-gate-"));
  mkdirSync(join(dir, "src/core/commands"), { recursive: true });
  writeFileSync(join(dir, "src/core/commands/dangerous.ts"), 'throw new Error("boom");\n');
  const run = runWithCheckout(dir, bash("rm -rf /tmp/x"));
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /^permission-gate: skipped, command allowed \(boom\)\n$/);
});

test("a checkout that throws a multiline non-Error value fails open with a one-line warning", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-permission-gate-"));
  mkdirSync(join(dir, "src/core/commands"), { recursive: true });
  writeFileSync(join(dir, "src/core/commands/dangerous.ts"), 'throw "first line\\nsecond line\\n\\tthird line";\n');
  const run = runWithCheckout(dir, bash("rm -rf /tmp/x"));
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr, "permission-gate: skipped, command allowed (first line second line third line)\n");
});

test("imports outside the checkout resolve normally once the hook is registered", async () => {
  await permissionGate(bash("ls"), {}, realCheckout);
  const dir = mkdtempSync(join(tmpdir(), "claude-permission-gate-"));
  writeFileSync(join(dir, "dep.ts"), 'export const value = "from dep.ts";\n');
  writeFileSync(join(dir, "extensionless-dep"), 'export const value = "from extensionless file";\n');
  writeFileSync(join(dir, "explicit.ts"), 'export { value } from "./dep.ts";\n');
  writeFileSync(join(dir, "bare.ts"), 'export { value } from "./dep";\n');
  writeFileSync(join(dir, "exact.ts"), 'export { value } from "./extensionless-dep";\n');
  writeFileSync(join(dir, "extensionless-dep.ts"), 'export const value = "from extensionless-dep.ts";\n');
  const load = (name: string) => import(pathToFileURL(join(dir, name)).href);
  assert.equal((await load("explicit.ts")).value, "from dep.ts");
  await assert.rejects(load("bare.ts"), { code: "ERR_MODULE_NOT_FOUND" });
  assert.equal((await load("exact.ts")).value, "from extensionless file");
});

function stubCheckout(command: string, rule: string) {
  const dir = mkdtempSync(join(tmpdir(), "claude-permission-gate-"));
  mkdirSync(join(dir, "src/core/commands"), { recursive: true });
  mkdirSync(join(dir, "src/shared/config"), { recursive: true });
  writeFileSync(
    join(dir, "src/core/commands/dangerous.ts"),
    `import { tag } from "./tag";\nexport const compileCommandPatterns = (p) => p;\nexport const checkDangerousCommand = ({ command }) => command === ${JSON.stringify(command)} ? { description: tag, pattern: "x" } : undefined;\n`,
  );
  writeFileSync(join(dir, "src/core/commands/tag.ts"), `export const tag = ${JSON.stringify(rule)};\n`);
  writeFileSync(
    join(dir, "src/shared/config/defaults.ts"),
    "export const DEFAULT_CONFIG = { permissionGate: { patterns: [], useBuiltinMatchers: true, requireConfirmation: true } };\n",
  );
  return dir;
}

test("the verdict comes from the checkout it is pointed at", () => {
  const dir = stubCheckout("stub-me", "stub rule");
  assert.equal(askReason(runWithCheckout(dir, bash("stub-me")).stdout), "Dangerous command: stub rule (pi-guardrails)");
  assert.equal(runWithCheckout(dir, bash("rm -rf /tmp/x")).stdout, "");
});
