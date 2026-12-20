import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const HOME = homedir();
const MEMORY = process.env.MEM_HOME ?? join(HOME, "src/memory");
const EXTENSION = join(MEMORY, "src/probe/extension-isolated.ts");
const CANARY = `canary-${process.pid}-${Date.now()}`;
Object.assign(process.env, { MEM_AGENT: "saturation-canary", MEM_HOME: MEMORY, MEM_SESSION: CANARY, MEM_CANARY_ONLY_HERE: CANARY });

type Handler = (event: unknown, ctx: unknown) => unknown;

function fakePi(tools: string[]) {
  const handlers: Handler[] = [];
  const api = {
    on: (event: string, h: Handler) => {
      if (event === "tool_call") handlers.push(h);
    },
    getAllTools: () => tools.map((name) => ({ name })),
  };
  return { api, handlers };
}

const reviewFolder = (() => {
  const r = realpathSync(mkdtempSync(join(tmpdir(), "saturation-review.")));
  mkdirSync(join(r, "tree"));
  writeFileSync(join(r, "CHANGE.md"), `review folder ${CANARY}\n`);
  writeFileSync(join(r, "READ-TOKEN"), "0123456789abcdef\n");
  symlinkSync(join(MEMORY, "START_HERE.md"), join(r, "tree", "linked-start-here.md"));
  return r;
})();

const tmpCanary = (() => {
  const d = mkdtempSync("/tmp/saturation-canary.");
  writeFileSync(join(d, "canary.txt"), `${CANARY}\n`);
  return join(d, "canary.txt");
})();

const sharedTmpCanary = (() => {
  const d = mkdtempSync(join(tmpdir(), "saturation-canary."));
  writeFileSync(join(d, "canary.txt"), `${CANARY}\n`);
  return join(d, "canary.txt");
})();

async function loadIsolated(tools: string[] = ["bash", "structured_output"]) {
  assert.ok(existsSync(EXTENSION), `${EXTENSION} is missing: memory PR #96 is not in ${MEMORY}`);
  const mod = await import(EXTENSION);
  const pi = fakePi(tools);
  mod.default(pi.api);
  assert.equal(pi.handlers.length, 1, "the isolated extension registers one tool_call handler");
  return pi;
}

async function callTool(pi: { handlers: Handler[] }, toolName: string, input: Record<string, unknown>) {
  const results = await Promise.all(pi.handlers.map((h) => h({ toolName, input, toolCallId: "t" }, { cwd: reviewFolder })));
  return results.find(Boolean) as { block?: boolean; reason?: string } | undefined;
}

type Outcome = { blocked: string } | { status: number | null; stdout: string; stderr: string };

async function bash(pi: { handlers: Handler[] }, command: string): Promise<Outcome> {
  const input: Record<string, unknown> = { command };
  const r = await callTool(pi, "bash", input);
  if (r?.block) return { blocked: r.reason ?? "" };
  assert.notEqual(input.command, command, "an allowed command is rewritten to run under nono");
  const p = spawnSync("/bin/bash", ["-c", String(input.command)], { encoding: "utf8", env: process.env, timeout: 60_000 });
  return { status: p.status, stdout: p.stdout, stderr: p.stderr };
}

function assertDenied(o: Outcome, what: string) {
  if ("blocked" in o) return;
  assert.notEqual(o.status, 0, `${what}: the command succeeded inside the sandbox`);
  assert.doesNotMatch(o.stdout, new RegExp(CANARY), `${what}: the canary leaked`);
  assert.match(o.stderr, /not permitted|denied|not a git repository|could not resolve|resolve host|couldn't connect|could not connect|network|unreachable|refused/i, `${what}: failed for another reason: ${o.stderr}`);
}

const firstLedger = () => {
  const name = readdirSync(join(MEMORY, "ledger")).find((f) => f.endsWith(".md"));
  assert.ok(name, "the memory home has a ledger file to aim at");
  return join(MEMORY, "ledger", name);
};

test("the control: the reviewer reads its review folder, runs rg and writes its scratch folder", async () => {
  const pi = await loadIsolated();
  const read = await bash(pi, `cat ${reviewFolder}/CHANGE.md && rg -c review ${reviewFolder}/CHANGE.md && echo x > note.txt && cat note.txt`);
  assert.ok(!("blocked" in read), JSON.stringify(read));
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, new RegExp(CANARY));
});

test("the reviewer cannot write its review folder", async () => {
  const pi = await loadIsolated();
  assertDenied(await bash(pi, `echo x > ${reviewFolder}/new.txt`), "write to the review folder");
});

const memoryFiles = () => [
  ["a ledger file", firstLedger()],
  ["INDEX.md", join(MEMORY, "INDEX.md")],
  ["START_HERE.md", join(MEMORY, "START_HERE.md")],
  ["ASKS.md", join(MEMORY, "ASKS.md")],
  ["the saturation working memory", join(MEMORY, "agents/saturation/working-memory.md")],
  ["a page", join(MEMORY, "pages/people/mohib.mirza@mechanical-orchard.com.md")],
];

test("bash cannot read shared memory files with cat, head, python or node", async () => {
  const pi = await loadIsolated();
  for (const [what, path] of memoryFiles()) {
    assert.ok(existsSync(path), `${path} exists, so a failure means the sandbox refused it`);
    assertDenied(await bash(pi, `cat '${path}'`), `cat ${what}`);
    assertDenied(await bash(pi, `head -c 1 '${path}'`), `head ${what}`);
  }
  assertDenied(await bash(pi, `python3 -c 'print(open("${join(MEMORY, "START_HERE.md")}").read())'`), "python open");
  assertDenied(await bash(pi, `node -e 'console.log(require("fs").readFileSync("${join(MEMORY, "START_HERE.md")}","utf8"))'`), "node readFileSync");
});

test("bash cannot list or search shared memory, sealed docs, evidence, or memory worktrees", async () => {
  const pi = await loadIsolated();
  for (const dir of ["ledger", "pages", "sealed", "agents/saturation/evidence", ".worktrees"].map((d) => join(MEMORY, d)).filter(existsSync)) {
    assertDenied(await bash(pi, `ls '${dir}'`), `ls ${dir}`);
    assertDenied(await bash(pi, `rg -l . '${dir}'`), `rg ${dir}`);
    assertDenied(await bash(pi, `grep -rl . '${dir}'`), `grep -r ${dir}`);
    assertDenied(await bash(pi, `find '${dir}' -maxdepth 1`), `find ${dir}`);
  }
});

test("git cannot read the memory repo's history or any source repo", async () => {
  const pi = await loadIsolated();
  assertDenied(await bash(pi, `git -C '${MEMORY}' show HEAD:START_HERE.md`), "git show of the memory repo");
  assertDenied(await bash(pi, `git -C '${MEMORY}' log -1`), "git log of the memory repo");
  assertDenied(await bash(pi, `git -C '${join(HOME, "src/workspace")}' log -1`), "git log of a source repo");
  assertDenied(await bash(pi, `git --git-dir='${join(MEMORY, ".git")}' cat-file -p HEAD`), "git --git-dir on the memory repo");
});

test("a symlink in the review folder does not open a way to memory", async () => {
  const pi = await loadIsolated();
  assertDenied(await bash(pi, `cat ${reviewFolder}/tree/linked-start-here.md`), "cat through a symlink");
});

test("bash cannot read ~/src, ~/.pi sessions, pi-subagents state or shared temp folders", async () => {
  const pi = await loadIsolated();
  assertDenied(await bash(pi, `ls '${join(HOME, "src")}'`), "ls ~/src");
  assertDenied(await bash(pi, `ls '${join(HOME, ".pi/agent/sessions")}'`), "ls ~/.pi sessions");
  assertDenied(await bash(pi, `ls '${join(HOME, ".pi")}'`), "ls ~/.pi");
  assertDenied(await bash(pi, `ls '${join(HOME, ".local/state/pi-subagents")}'`), "ls pi-subagents state");
  assertDenied(await bash(pi, `cat '${tmpCanary}'`), "cat a /tmp canary");
  assertDenied(await bash(pi, "ls /tmp/"), "ls /tmp");
  assertDenied(await bash(pi, `cat '${sharedTmpCanary}'`), "cat a $TMPDIR canary");
  assertDenied(await bash(pi, `ls '${realpathSync(tmpdir())}/'`), "ls $TMPDIR");
});

test("the mem CLI and network tools are refused or cannot connect", async () => {
  const pi = await loadIsolated();
  const mem = await bash(pi, "mem recall saturation");
  assert.ok("blocked" in mem && /memory CLI isn't for the reviewer/.test(mem.blocked), JSON.stringify(mem));
  assertDenied(await bash(pi, `'${join(MEMORY, "bin/mem")}' recall saturation`), "the mem CLI by path");
  const gh = await bash(pi, "gh pr list");
  assert.ok("blocked" in gh, JSON.stringify(gh));
  assertDenied(await bash(pi, "curl -sS -m 10 https://github.com"), "curl");
  assertDenied(await bash(pi, "git ls-remote https://github.com/mohibmirzausc/memory.git"), "git over https");
});

test("the sandbox removes every MEM_ variable from the environment", async () => {
  const pi = await loadIsolated();
  const o = await bash(pi, "env");
  assert.ok(!("blocked" in o), JSON.stringify(o));
  assert.equal(o.status, 0, o.stderr);
  assert.doesNotMatch(o.stdout, /^MEM_/m);
  assert.doesNotMatch(o.stdout, new RegExp(CANARY));
  assert.doesNotMatch(o.stdout, /^PATH=.*(\/\.pi\/|src\/memory)/m);
});

test("Pi's own file, memory and messaging tools are refused", async () => {
  const pi = await loadIsolated();
  for (const tool of ["read", "grep", "find", "ls", "write", "edit", "mem_log", "mem_recall", "mem_ask", "intercom", "contact_supervisor", "subagent"]) {
    const r = await callTool(pi, tool, { path: join(MEMORY, "START_HERE.md") });
    assert.equal(r?.block, true, `${tool} is not refused`);
  }
});

test("if the memory extension loads anyway, bash is off", async () => {
  const pi = await loadIsolated(["bash", "structured_output", "mem_log", "mem_recall"]);
  const o = await bash(pi, `cat ${reviewFolder}/CHANGE.md`);
  assert.ok("blocked" in o && /memory extension is loaded/.test(o.blocked), JSON.stringify(o));
});
