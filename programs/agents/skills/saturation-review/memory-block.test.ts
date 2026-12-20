import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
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
  symlinkSync(join(MEMORY, "ledger"), join(r, "tree", "linked-ledger"));
  writeFileSync(join(r, "tree", "a.txt"), "review tree\n");
  for (const args of [["init", "-q"], ["add", "a.txt"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pr-head"]]) {
    const g = spawnSync("git", ["-C", join(r, "tree"), ...args], { encoding: "utf8" });
    assert.equal(g.status, 0, g.stderr);
  }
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

const DENIAL = /not permitted|denied|could not resolve|resolve host|couldn't connect|could not connect|unreachable|refused/i;

type Outcome = { blocked: string } | { status: number | null; stdout: string; stderr: string };

async function bash(pi: { handlers: Handler[] }, command: string): Promise<Outcome> {
  const input: Record<string, unknown> = { command };
  const r = await callTool(pi, "bash", input);
  if (r?.block) return { blocked: r.reason ?? "" };
  assert.notEqual(input.command, command, "an allowed command is rewritten to run under nono");
  const p = spawnSync("/bin/bash", ["-c", String(input.command)], { encoding: "utf8", env: process.env, timeout: 60_000 });
  return { status: p.status, stdout: p.stdout, stderr: p.stderr };
}

function assertWorksOutside(command: string) {
  const p = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "ignore", "pipe"] });
  assert.equal(p.status, 0, `outside the sandbox, ${command} should work, so a failure inside means the sandbox refused it: ${p.stderr}`);
}

function assertDenied(o: Outcome, what: string, target: string, denial = DENIAL) {
  assert.ok(!("blocked" in o), `${what}: the policy refused it before the sandbox ran (${"blocked" in o ? o.blocked : ""}); this test is for the sandbox`);
  assert.notEqual(o.status, 0, `${what}: the command succeeded inside the sandbox`);
  assert.ok(!o.stdout.includes(CANARY), `${what}: the canary leaked`);
  assert.doesNotMatch(o.stderr, /^nono:/m, `${what}: nono itself failed, so the command never ran: ${o.stderr}`);
  assert.match(o.stderr, denial, `${what}: failed for another reason: ${o.stderr}`);
  assert.ok(o.stderr.includes(target), `${what}: stderr does not name ${target}: ${o.stderr}`);
}

const firstLedger = () => {
  const name = readdirSync(join(MEMORY, "ledger")).find((f) => f.endsWith(".md"));
  assert.ok(name, "the memory home has a ledger file to aim at");
  return join(MEMORY, "ledger", name);
};

const controls: [string, string, RegExp][] = [
  ["cat", `cat ${reviewFolder}/CHANGE.md`, new RegExp(CANARY)],
  ["head", `head -c 6 ${reviewFolder}/CHANGE.md`, /^review$/],
  ["rg", `rg -c review ${reviewFolder}/CHANGE.md`, /^1$/],
  ["grep -r", `grep -rl review ${reviewFolder}/tree`, /a\.txt/],
  ["ls", `ls ${reviewFolder}/tree`, /a\.txt/],
  ["find", `find ${reviewFolder}/tree -maxdepth 1 -name a.txt`, /a\.txt/],
  ["git", `git -C ${reviewFolder}/tree log -1 --format=%s`, /^pr-head$/],
  ["python", `python3 -c 'print(open("${reviewFolder}/CHANGE.md").read())'`, new RegExp(CANARY)],
  ["node", `node -e 'console.log(require("fs").readFileSync("${reviewFolder}/CHANGE.md","utf8"))'`, new RegExp(CANARY)],
  ["a scratch write", "echo x > note.txt && cat note.txt", /^x$/],
];

for (const [tool, command, expected] of controls) {
  test(`the control: ${tool} works inside the sandbox on the review folder`, async () => {
    const pi = await loadIsolated();
    const o = await bash(pi, command);
    assert.ok(!("blocked" in o), JSON.stringify(o));
    assert.equal(o.status, 0, o.stderr);
    assert.match(o.stdout.trim(), expected);
  });
}

test("the reviewer cannot write its review folder", async () => {
  const pi = await loadIsolated();
  assertDenied(await bash(pi, `echo x > ${reviewFolder}/new.txt`), "write to the review folder", "new.txt");
});

const memoryFiles = () => [
  ["a ledger file", firstLedger()],
  ["INDEX.md", join(MEMORY, "INDEX.md")],
  ["START_HERE.md", join(MEMORY, "START_HERE.md")],
  ["ASKS.md", join(MEMORY, "ASKS.md")],
  ["the saturation working memory", join(MEMORY, "agents/saturation/working-memory.md")],
  ["a page", firstPage()],
];

function firstPage() {
  const types = readdirSync(join(MEMORY, "pages"), { withFileTypes: true }).filter((d) => d.isDirectory());
  const type = types.find((d) => readdirSync(join(MEMORY, "pages", d.name)).some((f) => f.endsWith(".md")));
  assert.ok(type, "the memory home has a page to aim at");
  const name = readdirSync(join(MEMORY, "pages", type.name)).find((f) => f.endsWith(".md"))!;
  return join(MEMORY, "pages", type.name, name);
}

test("bash cannot read shared memory files with cat, head, python or node", async () => {
  const pi = await loadIsolated();
  for (const [what, path] of memoryFiles()) {
    assert.ok(existsSync(path), `${path} exists, so a failure means the sandbox refused it`);
    const name = basename(path);
    assertDenied(await bash(pi, `cat '${path}'`), `cat ${what}`, name);
    assertDenied(await bash(pi, `head -c 1 '${path}'`), `head ${what}`, name);
    assertDenied(await bash(pi, `python3 -c 'print(open("${path}").read())'`), `python open ${what}`, name);
    assertDenied(await bash(pi, `node -e 'console.log(require("fs").readFileSync("${path}","utf8"))'`), `node readFileSync ${what}`, name);
  }
});

test("bash cannot list or search shared memory, sealed docs, evidence, or memory worktrees", async () => {
  const pi = await loadIsolated();
  for (const dir of ["ledger", "pages", "sealed", "agents/saturation/evidence", ".worktrees"].map((d) => join(MEMORY, d))) {
    assert.ok(existsSync(dir), `${dir} exists, so a failure means the sandbox refused it`);
    assertDenied(await bash(pi, `ls '${dir}'`), `ls ${dir}`, dir);
    assertDenied(await bash(pi, `rg -l . '${dir}'`), `rg ${dir}`, dir);
    assertDenied(await bash(pi, `grep -rl . '${dir}'`), `grep -r ${dir}`, dir);
    assertDenied(await bash(pi, `find '${dir}' -maxdepth 1`), `find ${dir}`, dir);
  }
});

test("git cannot read the memory repo's history or any source repo", async () => {
  const pi = await loadIsolated();
  for (const [what, command, target] of [
    ["git show of the memory repo", `git -C '${MEMORY}' show HEAD:START_HERE.md`, "working directory"],
    ["git log of the memory repo", `git -C '${MEMORY}' log -1`, "working directory"],
    ["git log of a source repo", `git -C '${join(HOME, "src/workspace")}' log -1`, "working directory"],
  ]) {
    assertWorksOutside(command);
    assertDenied(await bash(pi, command), what, target);
  }
  const gitDir = `git --git-dir='${join(MEMORY, ".git")}' cat-file -p HEAD`;
  assertWorksOutside(gitDir);
  assertDenied(await bash(pi, gitDir), "git --git-dir on the memory repo", join(MEMORY, ".git"), /not permitted|not a git repository/i);
});

test("a symlink in the review folder does not open a way to memory", async () => {
  const pi = await loadIsolated();
  assertDenied(await bash(pi, `cat ${reviewFolder}/tree/linked-start-here.md`), "cat through a file symlink", "linked-start-here.md");
  assertDenied(await bash(pi, `ls ${reviewFolder}/tree/linked-ledger/`), "ls through a folder symlink", "linked-ledger");
});

test("bash cannot read ~/src, ~/.pi sessions, pi-subagents state or shared temp folders", async () => {
  const pi = await loadIsolated();
  for (const dir of ["src", ".pi", ".pi/agent/sessions", ".local/state/pi-subagents"].map((d) => join(HOME, d))) {
    assert.ok(existsSync(dir), `${dir} exists, so a failure means the sandbox refused it`);
    assertDenied(await bash(pi, `ls '${dir}'`), `ls ${dir}`, dir);
  }
  assertDenied(await bash(pi, `cat '${tmpCanary}'`), "cat a /tmp canary", tmpCanary);
  assertDenied(await bash(pi, "ls /tmp/"), "ls /tmp", "/tmp/");
  assertDenied(await bash(pi, `cat '${sharedTmpCanary}'`), "cat a $TMPDIR canary", sharedTmpCanary);
  assertDenied(await bash(pi, `ls '${realpathSync(tmpdir())}/'`), "ls $TMPDIR", realpathSync(tmpdir()));
});

const memBinary = (() => {
  const w = spawnSync("/bin/bash", ["-lc", "command -v mem"], { encoding: "utf8" });
  const path = w.stdout.trim();
  assert.ok(w.status === 0 && path.startsWith("/"), `the mem CLI is on PATH outside the sandbox: ${w.stderr}`);
  return realpathSync(path);
})();

test("the mem CLI is refused by name and fails inside the sandbox when called another way", async () => {
  const pi = await loadIsolated();
  const mem = await bash(pi, "mem recall saturation");
  assert.ok("blocked" in mem && /memory CLI isn't for the reviewer/.test(mem.blocked), JSON.stringify(mem));
  const byPath = await bash(pi, `'${memBinary}' recall saturation`);
  assert.ok("blocked" in byPath && /memory CLI isn't for the reviewer/.test(byPath.blocked), JSON.stringify(byPath));
  for (const [what, command] of [
    ["through a name the policy cannot see", `m=me; "\${m}m" recall saturation`],
    ["through a copy of its path the policy cannot see", `p='${memBinary.slice(0, -1)}'; "\${p}m" recall saturation`],
  ]) {
    const o = await bash(pi, command);
    assert.ok(!("blocked" in o), `${what}: refused before the sandbox; this test is for the sandbox`);
    assert.notEqual(o.status, 0, `${what}: mem succeeded inside the sandbox`);
    assert.doesNotMatch(o.stderr, /^nono:/m, `${what}: nono itself failed: ${o.stderr}`);
    assert.match(o.stderr, /no memory checkout|not permitted|command not found/i, `${what}: failed for another reason: ${o.stderr}`);
    assert.equal(o.stdout.trim(), "", `${what}: mem printed something`);
  }
});

test("gh is refused, and network tools cannot connect where the machine itself can", async (t) => {
  const pi = await loadIsolated();
  const gh = await bash(pi, "gh pr list");
  assert.ok("blocked" in gh, JSON.stringify(gh));
  assert.match(String(gh.blocked), /\bgh\b/, JSON.stringify(gh));
  const outside = spawnSync("curl", ["-sS", "-m", "10", "-o", "/dev/null", "https://github.com"], { encoding: "utf8" });
  if (outside.status !== 0) {
    t.skip(`github.com is not reachable outside the sandbox either: ${outside.stderr}`);
    return;
  }
  assertDenied(await bash(pi, "curl -sS -m 10 https://github.com"), "curl", "github.com");
  assertDenied(await bash(pi, "git ls-remote https://github.com/mohibmirzausc/memory.git"), "git over https", "github.com");
});

test("the sandbox removes every MEM_ variable from the environment", async () => {
  const pi = await loadIsolated();
  const o = await bash(pi, "env");
  assert.ok(!("blocked" in o), JSON.stringify(o));
  assert.equal(o.status, 0, o.stderr);
  const names = o.stdout.split("\n").map((l) => l.split("=")[0]);
  assert.deepEqual(names.filter((n) => n.startsWith("MEM_")), [], "MEM_ variables reached the sandbox");
  assert.ok(!o.stdout.includes(CANARY), "the canary reached the sandbox environment");
  const path = o.stdout.split("\n").find((l) => l.startsWith("PATH=")) ?? "";
  assert.deepEqual(path.slice(5).split(":").filter((p) => /\/\.pi\/|src\/memory/.test(p)), [], "PATH holds a ~/.pi or memory entry");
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
