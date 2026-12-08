import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { secretFiles } from "./secret-files.ts";

const entry = join(import.meta.dirname, "secret-files.ts");
const guardrails = join(homedir(), ".pi", "agent", "git", "github.com", "mechanical-orchard", "pi-guardrails");
const secretMessage = (file: string) =>
  `Accessing ${file} is not allowed. This file contains secrets. Explain to the user why you want to access this file, and if changes are needed ask the user to make them.`;

const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-secret-files-")));
const agentDir = join(root, "agent");
mkdirSync(agentDir);
const repo = join(root, "repo");
mkdirSync(join(repo, "config"), { recursive: true });
for (const file of [".env", ".env.example", "notes.txt", "config/.env.production"]) writeFileSync(join(repo, file), "TOKEN=fake\n");

function call(toolName: string, toolInput: Record<string, unknown>, cwd: string = repo) {
  return JSON.stringify({ hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput, cwd });
}

function run(stdin: string, env: Record<string, string> = {}, args: string[] = [entry]) {
  const base: Record<string, string | undefined> = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
  delete base.CLAUDE_SECRET_FILES;
  return spawnSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", ...args], {
    input: stdin,
    encoding: "utf8",
    env: { ...base, ...env },
    cwd: tmpdir(),
  });
}

function denyReason(stdout: string): string {
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, "PreToolUse");
  assert.equal(out.permissionDecision, "deny");
  return out.permissionDecisionReason;
}

function assertDenied(stdin: string, reason: string) {
  const result = run(stdin);
  assert.deepEqual([result.status, result.stderr], [0, ""], stdin);
  assert.equal(denyReason(result.stdout), reason, stdin);
}

function assertAllowed(stdin: string, env: Record<string, string> = {}) {
  const result = run(stdin, env);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""], stdin);
}

test("Read of .env is denied with pi-guardrails' block message", () => {
  assertDenied(call("Read", { file_path: join(repo, ".env") }), secretMessage(".env"));
});

test("a relative path resolves against the cwd in the hook input", () => {
  assertDenied(call("Read", { file_path: ".env" }), secretMessage(".env"));
  assertDenied(call("Read", { file_path: "config/.env.production" }), secretMessage("config/.env.production"));
  assertDenied(call("Read", { file_path: "../.env" }, join(repo, "config")), secretMessage(join(repo, ".env")));
  assertAllowed(call("Read", { file_path: ".env" }, join(repo, "config")));
});

test("an absolute path outside the cwd is matched by its basename", () => {
  assertDenied(call("Read", { file_path: join(repo, ".env") }, agentDir), secretMessage(join(repo, ".env")));
});

test("example and sample env files and non-secret files are allowed", () => {
  assertAllowed(call("Read", { file_path: ".env.example" }));
  assertAllowed(call("Read", { file_path: "notes.txt" }));
  assertAllowed(call("Bash", { command: "cat .env.example notes.txt" }));
});

test("a secret file that does not exist is allowed (onlyIfExists)", () => {
  assertAllowed(call("Read", { file_path: ".env.local" }));
  assertAllowed(call("Write", { file_path: ".env.prod", content: "x" }));
  assertAllowed(call("Bash", { command: "echo x > .dev.vars" }));
});

test("Write, Edit, MultiEdit, NotebookEdit, Grep and Glob on .env are denied", () => {
  const file = join(repo, ".env");
  assertDenied(call("Write", { file_path: file, content: "x" }), secretMessage(".env"));
  assertDenied(call("Edit", { file_path: file, old_string: "a", new_string: "b" }), secretMessage(".env"));
  assertDenied(call("MultiEdit", { file_path: file, edits: [] }), secretMessage(".env"));
  assertDenied(call("NotebookEdit", { notebook_path: file, new_source: "x" }), secretMessage(".env"));
  assertDenied(call("Grep", { pattern: "TOKEN", path: file }), secretMessage(".env"));
  assertDenied(call("Glob", { pattern: "*", path: file }), secretMessage(".env"));
});

test("Grep and Glob without a path, or with the secret only in the pattern, pass as in Pi", () => {
  assertAllowed(call("Grep", { pattern: "TOKEN" }));
  assertAllowed(call("Grep", { pattern: "TOKEN", glob: ".env" }));
  assertAllowed(call("Glob", { pattern: "**/.env" }));
});

test("Bash commands that touch .env are denied", () => {
  for (const command of ["cat .env", "grep TOKEN .env", "cp .env x", "echo hi > .env", "cat < .env", `cat ${join(repo, ".env")}`, "ls && cat config/.env.production"]) {
    assert.match(denyReason(run(call("Bash", { command })).stdout), /^Accessing .*\.env.* is not allowed\. This file contains secrets\./, command);
  }
});

test("a shell glob that expands to a secret file is denied", () => {
  assert.match(denyReason(run(call("Bash", { command: "cat .env*" })).stdout), /^Accessing .*\.env is not allowed/);
});

test("other tools pass without loading the checkout", () => {
  const result = run(call("WebFetch", { url: "https://example.com/.env" }), {}, [join(import.meta.dirname, "secret-files.ts")]);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
});

test("CLAUDE_SECRET_FILES=0 turns it off", () => {
  assertAllowed(call("Read", { file_path: ".env" }), { CLAUDE_SECRET_FILES: "0" });
  assertAllowed(call("Bash", { command: "cat .env" }), { CLAUDE_SECRET_FILES: "0" });
});

test("bad input fails open with a one-line stderr note", () => {
  for (const stdin of ["not json", ""]) {
    const result = run(stdin);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^secret-files: skipped, access allowed \(.+\)\n$/);
  }
});

test("tool input that is not an object, or has no path or command, passes", () => {
  assertAllowed(JSON.stringify({ tool_name: "Read", tool_input: "x", cwd: repo }));
  assertAllowed(JSON.stringify({ tool_name: "Read", cwd: repo }));
  assertAllowed(call("Read", {}));
  assertAllowed(call("Bash", {}));
});

test("a missing checkout fails open", async () => {
  await assert.rejects(secretFiles(call("Read", { file_path: ".env" }), { PI_CODING_AGENT_DIR: agentDir }, join(root, "no-such-checkout")), /Cannot find module/);
});

test("a malformed global config fails open instead of using the defaults", async () => {
  const file = join(agentDir, "extensions", "guardrails.json");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(file, '{"policies": {"rules": [');
  try {
    await assert.rejects(secretFiles(call("Read", { file_path: ".env" }), { PI_CODING_AGENT_DIR: agentDir }), SyntaxError);
  } finally {
    writeFileSync(file, "{}");
  }
});

test("a missing cwd in the hook input falls back to the process cwd", () => {
  const result = run(JSON.stringify({ tool_name: "Read", tool_input: { file_path: ".env" } }));
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
});

function withAgentConfig(config: unknown, body: () => void) {
  const file = join(agentDir, "extensions", "guardrails.json");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(file, JSON.stringify(config));
  try {
    body();
  } finally {
    writeFileSync(file, "{}");
  }
}

test("the global Pi guardrails config adds a rule and keeps the built-in secret rule", () => {
  writeFileSync(join(repo, "server.pem"), "k");
  withAgentConfig(
    { policies: { rules: [{ id: "keys", patterns: [{ pattern: "*.pem" }], protection: "noAccess", blockMessage: "No {file} for you" }] } },
    () => {
      assertDenied(call("Read", { file_path: "server.pem" }), "No server.pem for you");
      assertDenied(call("Read", { file_path: ".env" }), secretMessage(".env"));
    },
  );
});

test("a global rule with the id secret-files replaces the built-in one", () => {
  withAgentConfig(
    { policies: { rules: [{ id: "secret-files", patterns: [{ pattern: "notes.txt" }], protection: "noAccess", blockMessage: "custom {file}" }] } },
    () => {
      assertDenied(call("Read", { file_path: "notes.txt" }), "custom notes.txt");
      assertAllowed(call("Read", { file_path: ".env" }));
    },
  );
});

test("applyBuiltinDefaults false drops the built-in rules, enabled false and features.policies false turn the policy off", () => {
  withAgentConfig({ applyBuiltinDefaults: false }, () => assertAllowed(call("Read", { file_path: ".env" })));
  withAgentConfig({ enabled: false }, () => assertAllowed(call("Read", { file_path: ".env" })));
  withAgentConfig({ features: { policies: false } }, () => assertAllowed(call("Read", { file_path: ".env" })));
});

test("a rule with enabled false does not apply", () => {
  withAgentConfig({ policies: { rules: [{ id: "secret-files", enabled: false, patterns: [{ pattern: ".env" }], protection: "noAccess" }] } }, () =>
    assertAllowed(call("Read", { file_path: ".env" })),
  );
});

test("a readOnly rule blocks writes and Bash but not Read, Grep or Glob", () => {
  withAgentConfig({ policies: { rules: [{ id: "notes", patterns: [{ pattern: "notes.txt" }], protection: "readOnly", blockMessage: "ro {file}" }] } }, () => {
    assertAllowed(call("Read", { file_path: "notes.txt" }));
    assertAllowed(call("Grep", { pattern: "x", path: "notes.txt" }));
    assertDenied(call("Write", { file_path: "notes.txt", content: "x" }), "ro notes.txt");
    assertDenied(call("Edit", { file_path: "notes.txt", old_string: "a", new_string: "b" }), "ro notes.txt");
    assertDenied(call("Bash", { command: "echo x >> notes.txt" }), "ro notes.txt");
  });
});

test("a project .pi/extensions/guardrails.json overrides the global config", () => {
  const project = join(root, "project");
  mkdirSync(join(project, ".pi", "extensions"), { recursive: true });
  writeFileSync(join(project, ".env"), "TOKEN=fake\n");
  writeFileSync(join(project, ".pi", "extensions", "guardrails.json"), JSON.stringify({ policies: { rules: [{ id: "secret-files", enabled: false, patterns: [{ pattern: ".env" }], protection: "noAccess" }] } }));
  assertAllowed(call("Read", { file_path: ".env" }, project));
  mkdirSync(join(project, "sub"));
  assertAllowed(call("Read", { file_path: "../.env" }, join(project, "sub")));
  assertDenied(call("Read", { file_path: ".env" }), secretMessage(".env"));
});

type PiCase = { name: string; claude: [string, Record<string, unknown>]; pi: [string, Record<string, unknown>] };
const piCases: PiCase[] = [
  { name: "read .env", claude: ["Read", { file_path: ".env" }], pi: ["read", { path: ".env" }] },
  { name: "read absolute .env", claude: ["Read", { file_path: join(repo, ".env") }], pi: ["read", { path: join(repo, ".env") }] },
  { name: "read nested .env.production", claude: ["Read", { file_path: "config/.env.production" }], pi: ["read", { path: "config/.env.production" }] },
  { name: "read .env.example", claude: ["Read", { file_path: ".env.example" }], pi: ["read", { path: ".env.example" }] },
  { name: "read missing .env.local", claude: ["Read", { file_path: ".env.local" }], pi: ["read", { path: ".env.local" }] },
  { name: "read notes", claude: ["Read", { file_path: "notes.txt" }], pi: ["read", { path: "notes.txt" }] },
  { name: "write .env", claude: ["Write", { file_path: ".env", content: "x" }], pi: ["write", { path: ".env", content: "x" }] },
  { name: "edit .env", claude: ["Edit", { file_path: ".env", old_string: "a", new_string: "b" }], pi: ["edit", { path: ".env" }] },
  { name: "grep path .env", claude: ["Grep", { pattern: "T", path: ".env" }], pi: ["grep", { pattern: "T", path: ".env" }] },
  { name: "grep no path", claude: ["Grep", { pattern: "T" }], pi: ["grep", { pattern: "T" }] },
  { name: "glob path .env", claude: ["Glob", { pattern: "*", path: ".env" }], pi: ["find", { pattern: "*", path: ".env" }] },
  { name: "cat .env", claude: ["Bash", { command: "cat .env" }], pi: ["bash", { command: "cat .env" }] },
  { name: "grep TOKEN .env", claude: ["Bash", { command: "grep TOKEN .env" }], pi: ["bash", { command: "grep TOKEN .env" }] },
  { name: "cp .env x", claude: ["Bash", { command: "cp .env x" }], pi: ["bash", { command: "cp .env x" }] },
  { name: "redirect into .env", claude: ["Bash", { command: "echo hi > .env" }], pi: ["bash", { command: "echo hi > .env" }] },
  { name: "cat .env.example", claude: ["Bash", { command: "cat .env.example" }], pi: ["bash", { command: "cat .env.example" }] },
  { name: "quoted .env", claude: ["Bash", { command: 'cat ".env"' }], pi: ["bash", { command: 'cat ".env"' }] },
  { name: "piped", claude: ["Bash", { command: "cat notes.txt | tee .env" }], pi: ["bash", { command: "cat notes.txt | tee .env" }] },
  { name: "unparsable command", claude: ["Bash", { command: "cat .env 'unterminated" }], pi: ["bash", { command: "cat .env 'unterminated" }] },
  { name: "benign command", claude: ["Bash", { command: "ls -la" }], pi: ["bash", { command: "ls -la" }] },
];

async function piDecision(toolName: string, input: Record<string, unknown>): Promise<string | undefined> {
  const load = (file: string) => import(pathToFileURL(join(guardrails, file)).href);
  const [{ DEFAULT_CONFIG }, rules, targets, core] = await Promise.all([
    load("src/shared/config/defaults.ts"),
    load("extensions/guardrails/rules.ts"),
    load("extensions/guardrails/targets.ts"),
    load("src/core/index.ts"),
  ]);
  const policies = rules
    .compilePolicies(DEFAULT_CONFIG.policies.rules)
    .filter((policy: any) => rules.BLOCKED_TOOLS[policy.protection].has(toolName))
    .sort((a: any, b: any) => rules.protectionRank(b.protection) - rules.protectionRank(a.protection));
  if (policies.length === 0) return undefined;
  const found: string[] = await targets.extractTargets({ toolName, input }, repo, policies);
  const policyRules = rules.createPolicyRules(policies, repo);
  for (const target of found) {
    const safety = await core.checkAction({ kind: "file", path: target, origin: toolName }, policyRules);
    if (safety.kind !== "safe") return safety.reason;
  }
  return undefined;
}

test("the hook decides like pi-guardrails' own functions on the same input", async (t) => {
  await secretFiles(call("Bash", { command: "ls" }), { PI_CODING_AGENT_DIR: agentDir });
  const previous = process.cwd();
  process.chdir(repo);
  try {
    for (const { name, claude, pi } of piCases) {
      await t.test(name, async () => {
        const expected = await piDecision(pi[0], pi[1]);
        const result = run(call(claude[0], claude[1]));
        assert.equal(result.status, 0, result.stderr);
        const actual = result.stdout === "" ? undefined : denyReason(result.stdout);
        assert.equal(actual, expected);
      });
    }
  } finally {
    process.chdir(previous);
  }
});

test("the parity cases include both denials and allows", async () => {
  await secretFiles(call("Bash", { command: "ls" }), { PI_CODING_AGENT_DIR: agentDir });
  const decisions = await Promise.all(piCases.map(({ pi }) => piDecision(pi[0], pi[1])));
  assert.ok(decisions.some((decision) => decision !== undefined));
  assert.ok(decisions.some((decision) => decision === undefined));
});
