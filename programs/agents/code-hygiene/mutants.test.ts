import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { budgetReporter, chooseMutators, KEEP_ORDER } from "./mutants/budget.mjs";
import { makeIgnorer, RULE_IDS } from "./mutants/ignorers.mjs";
import { answersTable, readMutantConfig, type StrykerReport, summarize } from "./mutants.ts";

const CLI = join(import.meta.dirname, "code-hygiene.ts");
const STRYKER = process.env.CODE_HYGIENE_STRYKER;
const IDENTITY_ENV = ["MEM_AGENT", "MEM_SESSION", "PI_SESSION_ID", "PI_SUBAGENT_PARENT_SESSION", "PI_CODING_AGENT", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID"];
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !IDENTITY_ENV.includes(k) && k !== "CODE_HYGIENE_STRYKER"));
const scratch = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function repo(files: Record<string, string>): string {
  const dir = scratch("mutants-repo-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

type Cli = { status: number | null; stdout: string; stderr: string; log: string; state: string };

function cliWith(env: NodeJS.ProcessEnv, cwd: string, ...args: string[]): Cli {
  const log = join(scratch("mutants-log-"), "runs.jsonl");
  const state = env.CODE_HYGIENE_STATE ?? scratch("mutants-state-");
  const r = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", CLI, ...args], { cwd, encoding: "utf8", env: { ...cleanEnv(), CODE_HYGIENE_LOG: log, CODE_HYGIENE_STATE: state, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, log, state };
}

const logLines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const notes = (out: string) => out.split("\n").filter((l) => l.startsWith("note: ")).map((l) => l.slice(6));

type FakeMutant = { file: string; line: number; col?: number; mutator: string; replacement?: string; status: string; reason?: string; endCol?: number; endLine?: number };

function strykerJson(root: string, mutants: FakeMutant[], sources: Record<string, string>): StrykerReport {
  const files: StrykerReport["files"] = {};
  for (const [file, source] of Object.entries(sources)) files[file] = { source, mutants: [] };
  mutants.forEach((m, i) => {
    const col = m.col ?? 1;
    files[m.file]!.mutants.push({ id: String(i), mutatorName: m.mutator, replacement: m.replacement ?? "x", status: m.status, ...(m.reason ? { statusReason: m.reason } : {}), location: { start: { line: m.line, column: col }, end: { line: m.endLine ?? m.line, column: m.endCol ?? col + 3 } } });
  });
  void root;
  return { files };
}

type FakePlan = { plan: { testMs: number; byMutator: Record<string, number> }; report: StrykerReport };

function fakeStryker(report: StrykerReport | "slow" | { exit: number; output: string } | FakePlan | { steal: true; report: StrykerReport }): { bin: string; seen: string; calls: () => Record<string, unknown>[] } {
  const dir = scratch("fake-stryker-");
  const seen = join(dir, "seen.json");
  const callLog = join(dir, "calls.jsonl");
  const bin = join(dir, "stryker");
  const data = join(dir, "report.json");
  writeFileSync(data, JSON.stringify(report));
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const call = { args: process.argv.slice(2), config, cwd: process.cwd(), disable: process.env.CODE_HYGIENE_MUTANT_DISABLE ?? null, budgetMs: process.env.CODE_HYGIENE_MUTANT_BUDGET_MS ?? null, pid: process.pid };
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(call));
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(call) + "\\n");
let report = JSON.parse(fs.readFileSync(${JSON.stringify(data)}, "utf8"));
if (report.steal) { fs.writeFileSync(require("node:path").join(process.env.CODE_HYGIENE_STATE, "mutants.lock"), "1"); report = report.report; }
const finish = () => {
if (report === "slow") { process.on("SIGTERM", () => {}); require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" }); setTimeout(() => {}, 30000); }
else if (report.exit !== undefined) { process.stdout.write(report.output); process.exit(report.exit); }
else fs.writeFileSync(config.jsonReporter.fileName, JSON.stringify(report));
};
if (report.plan) {
  import(${JSON.stringify(join(import.meta.dirname, "mutants", "budget.mjs"))}).then(({ budgetReporter }) => {
    const reporter = budgetReporter(process.env);
    const excluded = config.mutator?.excludedMutations ?? [];
    reporter.onDryRunCompleted({ timing: { net: report.plan.testMs, overhead: 0 } });
    reporter.onMutationTestingPlanReady({ mutantPlans: Object.entries(report.plan.byMutator).filter(([m]) => !excluded.includes(m)).flatMap(([m, n]) => Array.from({ length: n }, () => ({ plan: "Run", mutant: { mutatorName: m } }))).concat([{ plan: "EarlyResult", mutant: { mutatorName: "StringLiteral" } }]) });
    report = report.report;
    finish();
  });
} else finish();
`,
  );
  chmodSync(bin, 0o755);
  return { bin, seen, calls: () => (existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}

const BASE_SRC = "export function f(x: number) {\n  return x;\n}\n";
const CHANGED_SRC = "export function f(x: number) {\n  if (x > 0) return 1;\n  return x;\n}\n";

function changedRepo(extra: Record<string, string> = {}, config: object = { mutants: { test: "node --test" } }) {
  const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify(config), ...extra });
  write(dir, { "src/a.ts": CHANGED_SRC });
  git(dir, "add", "-A");
  return dir;
}

describe("summarize", () => {
  const src = { "src/a.ts": "a\nb\nc\nd\ne\nf\ng\nh\n" };
  const run = (mutants: FakeMutant[]) => summarize(strykerJson("/r", mutants, src), "/r");

  it("shows one surviving mutant per line, a condition before a string, and counts the rest", () => {
    const { shown } = run([
      { file: "src/a.ts", line: 2, col: 1, mutator: "StringLiteral", status: "Survived" },
      { file: "src/a.ts", line: 2, col: 5, mutator: "ConditionalExpression", replacement: "true", status: "Survived" },
      { file: "src/a.ts", line: 2, col: 9, mutator: "MethodExpression", status: "Survived" },
      { file: "src/a.ts", line: 2, col: 12, mutator: "EqualityOperator", status: "Killed" },
    ]);
    assert.equal(shown.length, 1);
    assert.equal(shown[0]!.mutator, "ConditionalExpression");
    assert.equal(shown[0]!.survived, 3);
    assert.equal(shown[0]!.allSurvived, false);
  });

  it("puts a string mutant after block removal and other kinds", () => {
    assert.equal(run([{ file: "src/a.ts", line: 3, mutator: "StringLiteral", status: "Survived" }, { file: "src/a.ts", line: 3, col: 5, mutator: "ArrayDeclaration", status: "Survived" }]).shown[0]!.mutator, "ArrayDeclaration");
    assert.equal(run([{ file: "src/a.ts", line: 3, mutator: "ArrayDeclaration", status: "Survived" }, { file: "src/a.ts", line: 3, col: 5, mutator: "BlockStatement", status: "Survived" }]).shown[0]!.mutator, "BlockStatement");
  });

  it("joins neighbouring lines where every mutant survived into one entry, and a caught mutant splits them", () => {
    const { shown } = run([
      { file: "src/a.ts", line: 2, mutator: "StringLiteral", status: "Survived" },
      { file: "src/a.ts", line: 3, mutator: "ConditionalExpression", status: "Survived" },
      { file: "src/a.ts", line: 3, col: 6, mutator: "StringLiteral", status: "Survived" },
      { file: "src/a.ts", line: 5, mutator: "BlockStatement", status: "Survived" },
      { file: "src/a.ts", line: 6, mutator: "ConditionalExpression", status: "Killed" },
      { file: "src/a.ts", line: 7, mutator: "LogicalOperator", status: "Survived" },
    ]);
    assert.deepEqual(shown.map((s) => [s.start, s.end, s.total, s.allSurvived, s.mutator]), [
      [2, 5, 4, true, "ConditionalExpression"],
      [7, 7, 1, true, "LogicalOperator"],
    ]);
  });

  it("counts kills, survivors, timeouts and skips per mutator and per rule, and never a score", () => {
    const { summary } = run([
      { file: "src/a.ts", line: 2, mutator: "StringLiteral", status: "Survived" },
      { file: "src/a.ts", line: 3, mutator: "StringLiteral", status: "Killed" },
      { file: "src/a.ts", line: 4, mutator: "ConditionalExpression", status: "Timeout" },
      { file: "src/a.ts", line: 5, mutator: "StringLiteral", status: "Ignored", reason: "message-text: the wording" },
      { file: "src/a.ts", line: 6, mutator: "StringLiteral", status: "Ignored", reason: "message-text: the wording" },
      { file: "src/a.ts", line: 7, mutator: "BlockStatement", status: "Ignored", reason: "quiet-block: a block" },
    ]);
    assert.deepEqual(summary.byMutator, { StringLiteral: { killed: 1, survived: 1 }, ConditionalExpression: { killed: 1, survived: 0 } });
    assert.deepEqual(summary.ignoredByRule, { "message-text": 2, "quiet-block": 1 });
    assert.equal(summary.tested, 3);
    assert.equal(summary.killed, 2);
    assert.equal(summary.survived, 1);
    assert.equal(summary.ignored, 3);
    assert.ok(!("score" in summary));
  });

  it("counts kills, survivors and skips per file, so a run log shows each file's survivor rate", () => {
    const mutants: FakeMutant[] = [
      { file: "src/a.ts", line: 1, mutator: "ConditionalExpression", status: "Survived" },
      { file: "src/a.ts", line: 2, mutator: "ConditionalExpression", status: "Killed" },
      { file: "src/a.ts", line: 3, mutator: "ConditionalExpression", status: "Timeout" },
      { file: "src/a.ts", line: 4, mutator: "StringLiteral", status: "Ignored", reason: "message-text: the wording" },
      { file: "src/b.ts", line: 1, mutator: "BlockStatement", status: "NoCoverage" },
      { file: "src/c.ts", line: 1, mutator: "StringLiteral", status: "Ignored", reason: "message-text: the wording" },
      { file: "src/d.ts", line: 1, mutator: "StringLiteral", status: "CompileError" },
    ];
    const { summary } = summarize(strykerJson("/r", mutants, { "src/a.ts": "a\nb\nc\nd\n", "src/b.ts": "x\n", "src/c.ts": "x\n", "src/d.ts": "x\n", "src/e.ts": "x\n" }), "/r");
    assert.deepEqual(summary.byFile, {
      "src/a.ts": { tested: 3, killed: 2, survived: 1, ignored: 1 },
      "src/b.ts": { tested: 1, killed: 0, survived: 1, ignored: 0 },
      "src/c.ts": { tested: 0, killed: 0, survived: 0, ignored: 1 },
      "src/d.ts": { tested: 1, killed: 1, survived: 0, ignored: 0 },
    });
  });

  it("gives a mutant the same id when its line moves, and different mutants different ids", () => {
    const one = summarize(strykerJson("/r", [{ file: "src/a.ts", line: 2, mutator: "ConditionalExpression", replacement: "true", status: "Survived" }], { "src/a.ts": "x\nif (a) b();\n" }), "/r").shown[0]!;
    const moved = summarize(strykerJson("/r", [{ file: "src/a.ts", line: 4, mutator: "ConditionalExpression", replacement: "true", status: "Survived" }], { "src/a.ts": "x\ny\nz\nif (a) b();\n" }), "/r").shown[0]!;
    const other = summarize(strykerJson("/r", [{ file: "src/a.ts", line: 2, mutator: "ConditionalExpression", replacement: "false", status: "Survived" }], { "src/a.ts": "x\nif (a) b();\n" }), "/r").shown[0]!;
    assert.match(one.id, /^m[0-9a-f]{7}$/);
    assert.equal(one.id, moved.id);
    assert.notEqual(one.id, other.id);
  });

  it("shows at most 7 mutants per file, the most useful kinds first in line order, and counts the rest", () => {
    const source = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n");
    const mutants: FakeMutant[] = [];
    for (let line = 1; line <= 10; line++) {
      mutants.push({ file: "src/a.ts", line, mutator: line % 3 === 0 ? "ConditionalExpression" : "StringLiteral", status: "Survived" });
      mutants.push({ file: "src/a.ts", line, col: 9, mutator: "EqualityOperator", status: line % 3 === 0 ? "Survived" : "Killed" });
    }
    mutants.push({ file: "src/b.ts", line: 1, mutator: "StringLiteral", status: "Survived" });
    const { shown, summary } = summarize(strykerJson("/r", mutants, { "src/a.ts": source, "src/b.ts": "x\n" }), "/r");
    const inA = shown.filter((s) => s.file === "src/a.ts");
    assert.equal(inA.length, 7);
    assert.deepEqual(inA.map((s) => s.start), [1, 2, 3, 4, 5, 6, 9]);
    assert.equal(shown.filter((s) => s.file === "src/b.ts").length, 1);
    assert.deepEqual(summary.hiddenByFile, { "src/a.ts": 3 });
  });

  it("gives identical lines in one file different ids", () => {
    const src = { "src/a.ts": "a\nif (x) return;\nb\nc\nif (x) return;\n" };
    const { shown } = summarize(strykerJson("/r", [{ file: "src/a.ts", line: 2, mutator: "ConditionalExpression", status: "Survived" }, { file: "src/a.ts", line: 3, mutator: "BlockStatement", status: "Killed" }, { file: "src/a.ts", line: 5, mutator: "ConditionalExpression", status: "Survived" }], src), "/r");
    assert.equal(shown.length, 2);
    assert.notEqual(shown[0]!.id, shown[1]!.id);
  });

  it("does not join lines from different added blocks into one entry", () => {
    const report = strykerJson("/r", [{ file: "src/a.ts", line: 3, mutator: "ConditionalExpression", status: "Survived" }, { file: "src/a.ts", line: 7, mutator: "ConditionalExpression", status: "Survived" }], src);
    assert.deepEqual(summarize(report, "/r", new Map([["src/a.ts", [[2, 3], [7, 8]]]])).shown.map((s) => [s.start, s.end]), [[3, 3], [7, 7]]);
    assert.deepEqual(summarize(report, "/r", new Map([["src/a.ts", [[2, 8]]]])).shown.map((s) => [s.start, s.end]), [[3, 7]]);
  });

  it("reads files that Stryker names with absolute paths", () => {
    const r = strykerJson("/r", [{ file: "/r/src/a.ts", line: 1, mutator: "BlockStatement", status: "Survived" }], { "/r/src/a.ts": "x\n" });
    assert.equal(summarize(r, "/r").shown[0]!.file, "src/a.ts");
  });
});

describe("mutants settings in .code-hygiene.json", () => {
  it("accepts a test command, rules to switch off, a repo rules file, a time limit and workers", () => {
    assert.deepEqual(readMutantConfig({ test: "npm test", disable: ["message-text"], rules: "lint/mutants.mjs", timeoutMinutes: 10, workers: 3 }, "x"), { test: "npm test", disable: ["message-text"], rules: "lint/mutants.mjs", timeoutMinutes: 10, budgetMinutes: 10, workers: 3 });
    assert.deepEqual(readMutantConfig(undefined, "x"), { disable: [], timeoutMinutes: 30, budgetMinutes: 10, workers: 2 });
    assert.equal(readMutantConfig({ budgetMinutes: 25 }, "x").budgetMinutes, 25);
  });

  it("refuses unknown keys, unknown rule ids, empty commands, paths outside the repo and bad numbers", () => {
    assert.throws(() => readMutantConfig({ tests: "x" }, "x"), /unknown key tests/);
    assert.throws(() => readMutantConfig({ disable: ["logs"] }, "x"), /unknown rule logs .*logging/);
    assert.throws(() => readMutantConfig({ test: " " }, "x"), /"test" must be a command/);
    assert.throws(() => readMutantConfig({ rules: "../x.mjs" }, "x"), /"rules" must be a path inside the repo/);
    assert.throws(() => readMutantConfig({ rules: "/etc/x.mjs" }, "x"), /"rules" must be a path inside the repo/);
    assert.throws(() => readMutantConfig({ timeoutMinutes: 0 }, "x"), /"timeoutMinutes" must be a whole number from 1 to 240/);
    assert.throws(() => readMutantConfig({ workers: 9 }, "x"), /"workers" must be a whole number from 1 to 4/);
    assert.throws(() => readMutantConfig({ budgetMinutes: 0.5 }, "x"), /"budgetMinutes" must be a whole number from 1 to 240/);
    assert.throws(() => readMutantConfig("npm test", "x"), /must be an object/);
  });
});

describe("time budget", () => {
  it("keeps every mutator when the estimate fits the budget", () => {
    const c = chooseMutators({ StringLiteral: 10, ConditionalExpression: 5 }, 1000, 2, 60_000);
    assert.deepEqual([c.over, c.estimateMs, c.drop], [false, 7500, []]);
    assert.equal(chooseMutators({ ConditionalExpression: 2 }, 1000, 2, 1000).over, false);
  });

  it("the Stryker reporter writes the plan of mutants it will run and the test time with its overhead", () => {
    const plan = join(scratch("budget-"), "plan.json");
    const reporter = budgetReporter({ CODE_HYGIENE_MUTANT_PLAN: plan, CODE_HYGIENE_MUTANT_WORKERS: "2", CODE_HYGIENE_MUTANT_BUDGET_MS: "60000" });
    reporter.onDryRunCompleted({ timing: { net: 1000, overhead: 500 } });
    reporter.onMutationTestingPlanReady({ mutantPlans: [{ plan: "Run", mutant: { mutatorName: "Regex" } }, { plan: "Run", mutant: { mutatorName: "Regex" } }, { plan: "EarlyResult", mutant: { mutatorName: "StringLiteral" } }] });
    assert.deepEqual(JSON.parse(readFileSync(plan, "utf8")), { testMs: 1500, byMutator: { Regex: 2 } });
  });

  it("drops the least useful mutators first until the estimate fits", () => {
    const c = chooseMutators({ StringLiteral: 100, ObjectLiteral: 10, BlockStatement: 20, ConditionalExpression: 30, LogicalOperator: 10 }, 1000, 2, 30_000);
    assert.equal(c.over, true);
    assert.equal(c.estimateMs, 85_000);
    assert.deepEqual(c.keep, ["ConditionalExpression", "LogicalOperator", "BlockStatement"]);
    assert.deepEqual(c.drop, ["StringLiteral", "ObjectLiteral"]);
    assert.equal(c.keptMutants, 60);
    assert.equal(c.keptMs, 30_000);
  });

  it("keeps nothing when even the most useful mutator does not fit, and ranks unknown mutators before strings", () => {
    assert.deepEqual(chooseMutators({ ConditionalExpression: 100 }, 1000, 1, 10_000).keep, []);
    assert.deepEqual(chooseMutators({ ConditionalExpression: 100, LogicalOperator: 1 }, 1000, 1, 10_000).keep, []);
    assert.ok(KEEP_ORDER.indexOf("BlockStatement") < KEEP_ORDER.indexOf("StringLiteral"));
    assert.deepEqual(chooseMutators({ StringLiteral: 5, NewKind: 5 }, 1000, 1, 5000).keep, ["NewKind"]);
  });
});

describe("code-hygiene --mutants", () => {
  it("needs --staged or --base", () => {
    const r = cliWith({}, repo({ "a.ts": "x\n" }), "--mutants");
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--mutants needs --staged or --base/);
  });

  it("runs Stryker on the added TypeScript lines only, with the repo's test command, and shows each survivor once", () => {
    const dir = changedRepo({ "src/a.test.ts": "x\n", "README.md": "x\n" });
    write(dir, { "src/a.test.ts": "y\nz\n", "README.md": "y\n" });
    git(dir, "add", "-A");
    const report = strykerJson(dir, [
      { file: "src/a.ts", line: 2, col: 7, mutator: "ConditionalExpression", replacement: "true", status: "Survived", endCol: 12 },
      { file: "src/a.ts", line: 2, col: 3, mutator: "BlockStatement", status: "Killed" },
      { file: "src/a.ts", line: 2, col: 21, mutator: "StringLiteral", status: "Ignored", reason: "message-text: the wording" },
    ], { "src/a.ts": CHANGED_SRC });
    const { bin, seen } = fakeStryker(report);
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin }, dir, "--mutants", "--staged");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const got = JSON.parse(readFileSync(seen, "utf8"));
    assert.deepEqual(got.config.mutate, ["src/a.ts:2-2"]);
    assert.equal(got.config.commandRunner.command, "node --test");
    assert.equal(got.config.testRunner, "command");
    assert.equal(got.config.concurrency, 2);
    assert.equal(got.config.inPlace, false);
    assert.deepEqual(got.config.ignorers, ["code-hygiene"]);
    assert.ok(got.config.plugins.some((p: string) => p.endsWith("mutants/ignorers.mjs")));
    assert.equal(realpathSync(got.cwd), realpathSync(dir));
    const n = notes(r.stdout);
    assert.ok(n.some((l) => /^mutant m[0-9a-f]{7}: src\/a\.ts:2 \[ConditionalExpression\] `x > 0` -> `true`$/.test(l)), n.join("\n"));
    assert.ok(n.some((l) => l.startsWith("mutants: 1 of 2 survived on changed lines; 1 to answer")), n.join("\n"));
    assert.ok(n.includes("mutants: 1 skipped by rules (message-text 1)"), n.join("\n"));
    assert.match(r.stdout.trim().split("\n").at(-1)!, /^code-hygiene mutants: 1 to answer \(notes only; never fails\)$/);
    for (const rule of ["code-hygiene checks this", "assert the behaviour the code should have", "give the reason with --why", "the parameters of an exported function", "After 3 tests that fail to kill a mutant, stop"]) assert.ok(r.stdout.includes(rule), rule);
    const [line] = logLines(r.log);
    assert.equal(line.source, "code-hygiene");
    assert.equal(line.mode, "staged");
    assert.equal(line.mutants.survived, 1);
    assert.equal(line.mutants.shown, 1);
    assert.deepEqual(line.mutants.ignoredByRule, { "message-text": 1 });
    assert.deepEqual(line.mutants.byFile, { "src/a.ts": { tested: 2, killed: 1, survived: 1, ignored: 1 } });
  });

  it("escapes glob characters in file names, so Stryker mutates a path such as app/[id]/page.ts", () => {
    const dir = repo({ "app/[id]/page.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "app/[id]/page.ts": CHANGED_SRC });
    git(dir, "add", "-A");
    const { bin, seen } = fakeStryker(strykerJson(dir, [], { "app/[id]/page.ts": CHANGED_SRC }));
    cliWith({ CODE_HYGIENE_STRYKER: bin }, dir, "--mutants", "--staged");
    assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")).config.mutate, ["app/[[]id[]]/page.ts:2-2"]);
  });

  it("skips a file name with braces and a comma, which Stryker cannot take with a line range, and says so", () => {
    const dir = repo({ "src/{x,y}.ts": BASE_SRC, "src/{a{b},c}.ts": BASE_SRC, "src/x}{,y.ts": BASE_SRC, "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/{x,y}.ts": CHANGED_SRC, "src/{a{b},c}.ts": CHANGED_SRC, "src/x}{,y.ts": CHANGED_SRC, "src/a.ts": CHANGED_SRC });
    git(dir, "add", "-A");
    const { bin, seen } = fakeStryker(strykerJson(dir, [], { "src/a.ts": CHANGED_SRC }));
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin }, dir, "--mutants", "--staged");
    assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")).config.mutate, ["src/a.ts:2-2", "src/x[}][{],y.ts:2-2"]);
    for (const file of ["src/{x,y}.ts", "src/{a{b},c}.ts"]) assert.ok(notes(r.stdout).includes(`mutants not checked for ${file}: Stryker cannot take a line range for a file name with braces and a comma`), r.stdout);
  });

  it("shows no mutants from files outside the changed lines, even when Stryker reports them", () => {
    const dir = changedRepo();
    const r = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [{ file: "src/a.ts", line: 2, mutator: "ConditionalExpression", status: "Survived" }, { file: "src/b.ts", line: 2, mutator: "ConditionalExpression", status: "Survived" }], { "src/a.ts": CHANGED_SRC, "src/b.ts": CHANGED_SRC })).bin }, dir, "--mutants", "--staged");
    const n = notes(r.stdout);
    assert.ok(n.some((l) => l.includes("src/a.ts:2")), n.join("\n"));
    assert.ok(!n.some((l) => l.includes("src/b.ts")), n.join("\n"));
  });

  it("says so when rules skipped every mutant, instead of saying all were caught", () => {
    const dir = changedRepo();
    const r = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [{ file: "src/a.ts", line: 2, mutator: "StringLiteral", status: "Ignored", reason: "message-text: x" }], { "src/a.ts": CHANGED_SRC })).bin }, dir, "--mutants", "--staged");
    const n = notes(r.stdout);
    assert.ok(n.includes("mutants: every mutant on the changed lines was skipped by rules"), n.join("\n"));
    assert.ok(!n.some((l) => l.includes("caught by the tests")), n.join("\n"));
  });

  it("stops Stryker and its children when code-hygiene itself is stopped", async () => {
    const dir = changedRepo();
    const { bin, seen } = fakeStryker("slow");
    const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", CLI, "--mutants", "--staged"], { cwd: dir, env: { ...cleanEnv(), CODE_HYGIENE_LOG: "off", CODE_HYGIENE_STATE: scratch("mutants-state-"), CODE_HYGIENE_STRYKER: bin }, stdio: "ignore" });
    const until = async (ok: () => boolean, ms: number) => {
      for (const end = Date.now() + ms; Date.now() < end; ) {
        if (ok()) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return ok();
    };
    assert.ok(await until(() => existsSync(seen), 10_000));
    const pid = JSON.parse(readFileSync(seen, "utf8")).pid as number;
    child.kill("SIGTERM");
    const gone = () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    assert.ok(await until(gone, 5000), `fake Stryker ${pid} still runs after code-hygiene was stopped`);
  });

  it("passes the switched-off rules and the repo's own rules file to Stryker", () => {
    const dir = changedRepo({ "lint/mutants.mjs": "export const strykerPlugins = [];\n" }, { mutants: { test: "true", disable: ["message-text", "encoding"], rules: "lint/mutants.mjs", workers: 1 } });
    const { bin, seen } = fakeStryker(strykerJson(dir, [], { "src/a.ts": CHANGED_SRC }));
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin }, dir, "--mutants", "--staged");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const got = JSON.parse(readFileSync(seen, "utf8"));
    assert.equal(got.disable, "message-text,encoding");
    assert.deepEqual(got.config.ignorers, ["code-hygiene", "repo"]);
    assert.ok(got.config.plugins.includes(join(realpathSync(dir), "lint/mutants.mjs")));
    assert.equal(got.config.concurrency, 1);
    assert.ok(notes(r.stdout).includes("mutants: no mutant to test on the changed lines"), r.stdout);
  });

  it("says all mutants were caught when none survived", () => {
    const dir = changedRepo();
    const { bin } = fakeStryker(strykerJson(dir, [{ file: "src/a.ts", line: 2, mutator: "ConditionalExpression", status: "Killed" }], { "src/a.ts": CHANGED_SRC }));
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin }, dir, "--mutants", "--staged");
    assert.ok(notes(r.stdout).includes("mutants: all 1 caught by the tests"), r.stdout);
    assert.match(r.stdout, /code-hygiene mutants: 0 to answer/);
  });

  it("says why it did not check: no test command, no Stryker, no TypeScript change, a missing rules file", () => {
    const noTest = changedRepo({}, {});
    assert.ok(notes(cliWith({ CODE_HYGIENE_STRYKER: fakeStryker({ files: {} }).bin }, noTest, "--mutants", "--staged").stdout).some((l) => l.startsWith('mutants not checked: set "mutants": { "test": "<a fast test command>" } in .code-hygiene.json')));
    const noStryker = changedRepo();
    const r = cliWith({}, noStryker, "--mutants", "--staged");
    assert.ok(notes(r.stdout).some((l) => l.startsWith("mutants not checked: CODE_HYGIENE_STRYKER is not set to an absolute path")), r.stdout);
    assert.match(r.stdout, /code-hygiene mutants: not checked/);
    assert.equal(r.status, 0);
    const docs = repo({ "a.md": "x\n", ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(docs, { "a.md": "y\n" });
    git(docs, "add", "-A");
    assert.ok(notes(cliWith({ CODE_HYGIENE_STRYKER: fakeStryker({ files: {} }).bin }, docs, "--mutants", "--staged").stdout).includes("mutants: no TypeScript or JavaScript lines changed"));
    const noRules = changedRepo({}, { mutants: { test: "true", rules: "lint/none.mjs" } });
    const nr = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker({ files: {} }).bin }, noRules, "--mutants", "--staged");
    assert.equal(nr.status, 2);
    assert.match(nr.stdout, /error: .code-hygiene.json: mutants "rules" file lint\/none.mjs does not exist/);
  });

  it("warns when no mutant at all was caught, since a test command that runs no test passes for every mutant", () => {
    const dir = changedRepo();
    const mutants = [1, 2, 3].map((col) => ({ file: "src/a.ts", line: 2, col, mutator: "ConditionalExpression", status: "Survived" }));
    const r = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, mutants, { "src/a.ts": CHANGED_SRC })).bin }, dir, "--mutants", "--staged");
    assert.ok(notes(r.stdout).includes('mutants: no mutant was caught. Check that "node --test" really runs the tests that cover the changed code: a command that runs no test passes for every mutant'), r.stdout);
  });

  it("estimates the run time first, and when it is over the budget, runs again without the least useful mutators and says so", () => {
    const dir = changedRepo();
    const report = strykerJson(dir, [{ file: "src/a.ts", line: 2, col: 7, mutator: "ConditionalExpression", replacement: "true", status: "Survived", endCol: 12 }], { "src/a.ts": CHANGED_SRC });
    const fake = fakeStryker({ plan: { testMs: 6000, byMutator: { ConditionalExpression: 20, StringLiteral: 200 } }, report });
    const r = cliWith({ CODE_HYGIENE_STRYKER: fake.bin, CODE_HYGIENE_MUTANT_BUDGET_MS: "600000" }, dir, "--mutants", "--staged");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const calls = fake.calls();
    assert.equal(calls.length, 2, r.stdout);
    assert.equal(calls[0]!.budgetMs, "600000");
    assert.equal(calls[1]!.budgetMs, null);
    assert.deepEqual((calls[1]!.config as { mutator: { excludedMutations: string[] } }).mutator.excludedMutations, ["StringLiteral"]);
    const n = notes(r.stdout);
    assert.ok(n.includes("mutants: about 11 min for 220 mutants (one test run 6 s, 2 workers) is over the 10 min budget (mutants.budgetMinutes); tested only ConditionalExpression (20 mutants, about 1 min); not tested: StringLiteral 200. This is expected; answer the mutants shown"), n.join("\n"));
    assert.ok(n.some((l) => l.startsWith("mutant m")), n.join("\n"));
    const [line] = logLines(r.log);
    assert.equal(line.mutants.estimateSeconds, 60);
    assert.deepEqual(line.mutants.notTested, { StringLiteral: 200 });
  });

  it("runs once and logs the estimate when it fits the budget", () => {
    const dir = changedRepo();
    const fake = fakeStryker({ plan: { testMs: 1000, byMutator: { ConditionalExpression: 3 } }, report: strykerJson(dir, [], { "src/a.ts": CHANGED_SRC }) });
    const r = cliWith({ CODE_HYGIENE_STRYKER: fake.bin }, dir, "--mutants", "--staged");
    assert.equal(fake.calls().length, 1, r.stdout);
    assert.ok(!notes(r.stdout).some((l) => l.includes("budget")), r.stdout);
    assert.equal(logLines(r.log)[0].mutants.estimateSeconds, 2);
  });

  it("does not check when even the most useful mutators do not fit the budget", () => {
    const dir = changedRepo({}, { mutants: { test: "true", budgetMinutes: 1 } });
    const fake = fakeStryker({ plan: { testMs: 60_000, byMutator: { ConditionalExpression: 5 } }, report: strykerJson(dir, [], { "src/a.ts": CHANGED_SRC }) });
    const r = cliWith({ CODE_HYGIENE_STRYKER: fake.bin }, dir, "--mutants", "--staged");
    assert.equal(fake.calls().length, 1);
    assert.ok(notes(r.stdout).includes("mutants not checked: even the 5 ConditionalExpression mutants would take about 2.5 min (one test run 60 s, 2 workers), over the 1 min budget. Point mutants.test at fewer, faster tests, or ask the repo owner to raise mutants.budgetMinutes"), r.stdout);
  });

  it("says how many lines it did not show in a file with many survivors", () => {
    const dir = changedRepo();
    const source = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join("\n");
    const report = strykerJson(dir, Array.from({ length: 9 }, (_, i) => ({ file: "src/a.ts", line: i + 1, mutator: "ConditionalExpression", status: "Survived" })).flatMap((m) => [m, { ...m, col: 9, mutator: "EqualityOperator", status: "Killed" }]), { "src/a.ts": source });
    const r = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(report).bin }, dir, "--mutants", "--staged");
    assert.ok(notes(r.stdout).includes("mutants: 2 more lines with survivors in src/a.ts are not shown (at most 7 per file, the most useful kinds first); you do not need to answer them"), r.stdout);
  });

  it("reports a Stryker failure with the end of its output", () => {
    const dir = changedRepo();
    const { bin } = fakeStryker({ exit: 1, output: "line 1\nERROR There were failed tests in the initial test run.\n" });
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin }, dir, "--mutants", "--staged");
    assert.equal(r.status, 0);
    assert.ok(notes(r.stdout).some((l) => l.startsWith("mutants not checked: Stryker exited with 1: ") && l.includes("failed tests in the initial test run")), r.stdout);
  });

  it("reports exit 75 without a plan file as a Stryker failure, not as an estimate", () => {
    const dir = changedRepo();
    const r = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker({ exit: 75, output: "out of budget?\n" }).bin }, dir, "--mutants", "--staged");
    assert.ok(notes(r.stdout).includes("mutants not checked: Stryker exited with 75: out of budget?"), r.stdout);
  });

  it("runs one mutation run at a time on the machine, and takes over a lock whose process is gone", () => {
    const dir = changedRepo();
    const state = scratch("mutants-state-");
    const live = spawnSync("sh", ["-c", "sleep 20 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(state, "mutants.lock"), `${live} ${Date.now() + 60_000}`);
    const { bin, seen } = fakeStryker(strykerJson(dir, [], { "src/a.ts": CHANGED_SRC }));
    const busy = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    assert.ok(notes(busy.stdout).includes(`mutants not checked: another mutation run is going (pid ${live}, lock ${join(state, "mutants.lock")}); run it again when it ends`), busy.stdout);
    assert.ok(!existsSync(seen));
    writeFileSync(join(state, "mutants.lock"), `${live} ${Date.now() - 1000}`);
    const aged = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    assert.ok(existsSync(seen), `a lock past its own expiry time is taken over: ${aged.stdout}`);
    for (const content of [live, `${live} NaN`, `${live} ${Date.now() + 1e12}`]) {
      rmSync(seen, { force: true });
      writeFileSync(join(state, "mutants.lock"), content);
      const r = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
      assert.ok(existsSync(seen), `a lock "${content}" without a sane expiry is taken over: ${r.stdout}`);
    }
    rmSync(seen, { force: true });
    process.kill(Number(live));
    writeFileSync(join(state, "mutants.lock"), "999999");
    const free = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    assert.ok(existsSync(seen), free.stdout);
    assert.ok(!existsSync(join(state, "mutants.lock")));
  });

  it("says it could not check when the state folder cannot be made", () => {
    const dir = changedRepo();
    const blocker = join(scratch("mutants-state-"), "file");
    writeFileSync(blocker, "");
    const { bin, seen } = fakeStryker(strykerJson(dir, [], { "src/a.ts": CHANGED_SRC }));
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: join(blocker, "state") }, dir, "--mutants", "--staged");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(notes(r.stdout).some((l) => l.startsWith(`mutants not checked: could not create the state folder ${join(blocker, "state")}`) && l.includes("CODE_HYGIENE_STATE")), r.stdout);
    assert.ok(!existsSync(seen));
  });

  it("leaves a lock that another run took over while this run was going", () => {
    const dir = changedRepo();
    const state = scratch("mutants-state-");
    cliWith({ CODE_HYGIENE_STRYKER: fakeStryker({ steal: true, report: strykerJson(dir, [], { "src/a.ts": CHANGED_SRC }) }).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    assert.equal(readFileSync(join(state, "mutants.lock"), "utf8"), "1");
  });

  it("stops Stryker and its children at the time limit, and says so", () => {
    const dir = changedRepo();
    const { bin, seen } = fakeStryker("slow");
    const started = Date.now();
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_MUTANT_TIMEOUT_MS: "1500" }, dir, "--mutants", "--staged");
    assert.ok(Date.now() - started < 15_000, "a Stryker that ignores SIGTERM is still stopped at the time limit");
    assert.ok(notes(r.stdout).includes("mutants not checked: Stryker took longer than 1.5 s and was stopped"), r.stdout);
    const pid = JSON.parse(readFileSync(seen, "utf8")).pid;
    assert.throws(() => process.kill(pid, 0));
  });
});

describe("code-hygiene answer", () => {
  const target = (status: string, line = 2) => [{ file: "src/a.ts", line, col: 7, mutator: "ConditionalExpression", replacement: "true", status, endCol: 12 }];

  function shownRun(test = "true") {
    const dir = changedRepo({}, { mutants: { test } });
    const state = scratch("mutants-state-");
    const { bin } = fakeStryker(strykerJson(dir, target("Survived"), { "src/a.ts": CHANGED_SRC }));
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}):/.exec(r.stdout)![1]!;
    return { dir, state, id };
  }

  it("records killed, changed and not-useful answers with the mutant's details in the run log", () => {
    const { dir, state, id } = shownRun();
    const killing = fakeStryker(strykerJson(dir, target("Killed"), { "src/a.ts": CHANGED_SRC })).bin;
    for (const args of [["killed"], ["changed"], ["not-useful", "equivalent", "--why", "x is never 0 here"]]) {
      const r = cliWith({ CODE_HYGIENE_STATE: state, MEM_AGENT: "tester", CODE_HYGIENE_STRYKER: killing }, dir, "answer", id, ...args);
      assert.equal(r.status, 0, r.stderr);
      const [line] = logLines(r.log);
      assert.equal(line.source, "code-hygiene answer");
      assert.equal(line.answer, args[0]);
      assert.equal(line.agent, "tester");
      assert.deepEqual({ id: line.mutant.id, file: line.mutant.file, line: line.mutant.line, mutator: line.mutant.mutator }, { id, file: "src/a.ts", line: 2, mutator: "ConditionalExpression" });
      if (args[0] === "not-useful") {
        assert.equal(line.reason, "equivalent");
        assert.equal(line.why, "x is never 0 here");
      }
    }
  });

  it("checks a killed answer: the tests pass on the current code, and Stryker catches that same mutant, not a look-alike", () => {
    const { dir, state, id } = shownRun();
    const moved = "  const y = x > 0 ? 1 : 0;\n  if (x > 0) return 1;\n  return x;\n}\n";
    write(dir, { "src/a.ts": moved, "src/b.ts": moved });
    const [real] = target("Killed", 2);
    const decoys = [
      { ...real!, status: "Survived", replacement: "false" },
      { ...real!, status: "Survived", col: 8, endCol: 13 },
      { ...real!, status: "Survived", line: 1 },
      { ...real!, status: "Survived", mutator: "EqualityOperator" },
    ];
    const report = strykerJson(dir, [{ ...real!, file: "src/b.ts", status: "Survived" }, ...decoys, real!], { "src/b.ts": moved, "src/a.ts": moved });
    const fake = fakeStryker(report);
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const calls = fake.calls();
    assert.equal(calls.length, 1);
    assert.deepEqual((calls[0]!.config as { mutate: string[] }).mutate, ["src/a.ts:2-2"]);
    assert.match(r.stdout, /checked: the tests pass on the current code twice, and Stryker caught the mutant \(Killed\) on src\/a\.ts:2/);
    const [line] = logLines(r.log);
    assert.deepEqual(line.checked, { line: 2, status: "Killed", testRuns: 2 });
  });

  it("checks a killed answer on the line where the mutant's line is now, after lines were added above it", () => {
    const { dir, state, id } = shownRun();
    const moved = `// one\n// two\n${CHANGED_SRC}`;
    write(dir, { "src/a.ts": moved });
    const fake = fakeStryker(strykerJson(dir, target("Killed", 4), { "src/a.ts": moved }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual((fake.calls()[0]!.config as { mutate: string[] }).mutate, ["src/a.ts:4-4"]);
  });

  it("checks a killed answer for a mutant that spans several lines on all of its lines", () => {
    const multi = "export function f(x: number) {\n  if (x > 0) {\n    return 1;\n  }\n  return x;\n}\n";
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": multi });
    git(dir, "add", "-A");
    const state = scratch("mutants-state-");
    const block = (status: string) => [{ file: "src/a.ts", line: 2, col: 14, endLine: 4, endCol: 4, mutator: "BlockStatement", replacement: "{}", status }];
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, block("Survived"), { "src/a.ts": multi })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:2/.exec(run.stdout)![1]!;
    const fake = fakeStryker(strykerJson(dir, block("Killed"), { "src/a.ts": multi }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual((fake.calls()[0]!.config as { mutate: string[] }).mutate, ["src/a.ts:2-4"]);
  });

  it("checks the block it showed, not another block whose first line is the same", () => {
    const fn = (name: string, a: number, b: number) => `export function ${name}(x: number) {\n  if (x) {\n    return ${a};\n  } else {\n    return ${b};\n  }\n}\n`;
    const before = fn("f", 1, 2) + fn("g", 3, 4);
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": before });
    git(dir, "add", "-A");
    const elseBlock = (line: number, status: string) => ({ file: "src/a.ts", line, col: 10, endLine: line + 2, endCol: 4, mutator: "BlockStatement", replacement: "{}", status });
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Survived")], { "src/a.ts": before })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:11/.exec(run.stdout)![1]!;
    const after = `${"// x\n".repeat(7)}${before}`;
    write(dir, { "src/a.ts": after });
    const fake = fakeStryker(strykerJson(dir, [elseBlock(11, "Killed"), elseBlock(18, "Survived")], { "src/a.ts": after }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /the mutant on src\/a\.ts:18 \(shown as line 11; the code moved\) still survives/);
    const config = fake.calls()[0]!.config as { mutate: string[]; mutator: { excludedMutations: string[] } };
    assert.deepEqual(config.mutate, ["src/a.ts:18-20"], "a block with other text is not sent to Stryker");
    assert.ok(config.mutator.excludedMutations.includes("StringLiteral") && !config.mutator.excludedMutations.includes("BlockStatement"));
  });

  it("tells identical blocks apart by their order in the file, and sends Stryker only the shown one", () => {
    const fn = (name: string) => `export function ${name}(x: number) {\n  if (x) {\n    return 1;\n  } else {\n    return 0;\n  }\n}\n`;
    const before = ["f", "g", "h", "i", "j"].map(fn).join("");
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": before });
    git(dir, "add", "-A");
    const elseBlock = (line: number, status: string) => ({ file: "src/a.ts", line, col: 10, endLine: line + 2, endCol: 4, mutator: "BlockStatement", replacement: "{}", status });
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Survived")], { "src/a.ts": before })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:11/.exec(run.stdout)![1]!;
    const after = `${"// x\n".repeat(7)}${before}`;
    write(dir, { "src/a.ts": after });
    const fake = fakeStryker(strykerJson(dir, [elseBlock(11, "Killed"), elseBlock(18, "Survived"), elseBlock(25, "Killed"), elseBlock(32, "Killed"), elseBlock(39, "Killed")], { "src/a.ts": after }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /the mutant on src\/a\.ts:18 \(shown as line 11; the code moved\) still survives/);
    const config = fake.calls()[0]!.config as { mutate: string[] };
    assert.deepEqual(config.mutate, ["src/a.ts:18-20"]);
  });

  it("says the block is gone when its first line is still there but its body changed", () => {
    const src = (b: number) => `export function f(x: number) {\n  if (x) {\n    return 1;\n  } else {\n    return ${b};\n  }\n}\n`;
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": src(0) });
    git(dir, "add", "-A");
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [{ file: "src/a.ts", line: 4, col: 10, endLine: 6, endCol: 4, mutator: "BlockStatement", replacement: "{}", status: "Survived" }], { "src/a.ts": src(0) })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}):/.exec(run.stdout)![1]!;
    write(dir, { "src/a.ts": src(9) });
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [], { "src/a.ts": src(9) })).bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /src\/a\.ts no longer has `\{ return 0; \}`; if this mutant made you change the code, answer changed/);
  });

  it("checks an id saved before the lines above were kept, when its code has a single copy", () => {
    const { dir, state, id } = shownRun();
    const file = join(state, "mutants", readdirSync(join(state, "mutants"))[0]!);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { shown: { target: Record<string, unknown> }[] };
    for (const m of saved.shown) delete m.target.above;
    writeFileSync(file, JSON.stringify(saved));
    const fake = fakeStryker(strykerJson(dir, target("Killed"), { "src/a.ts": CHANGED_SRC }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fake.calls().length, 1);
  });

  it("refuses an old id whose code now has identical copies", () => {
    const fn = (name: string) => `export function ${name}(x: number) {\n  if (x) {\n    return 1;\n  } else {\n    return 0;\n  }\n}\n`;
    const before = fn("f") + fn("g");
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": before });
    git(dir, "add", "-A");
    const elseBlock = (line: number, status: string) => ({ file: "src/a.ts", line, col: 10, endLine: line + 2, endCol: 4, mutator: "BlockStatement", replacement: "{}", status });
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Survived")], { "src/a.ts": before })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:11/.exec(run.stdout)![1]!;
    const file = join(state, "mutants", readdirSync(join(state, "mutants"))[0]!);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { shown: { target: Record<string, unknown> }[] };
    for (const m of saved.shown) delete m.target.above;
    writeFileSync(file, JSON.stringify(saved));
    const fake = fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Killed")], { "src/a.ts": before }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /this id was saved by an older code-hygiene, and src\/a\.ts has 2 copies of `\{ return 0; \}`/);
    assert.equal(fake.calls().length, 0);
  });

  it("refuses when no copy of the block has the same lines above it as when it was shown", () => {
    const fn = (name: string, b: number) => `export function ${name}(x: number) {\n  if (x) {\n    return 1;\n  } else {\n    return ${b};\n  }\n}\n`;
    const before = fn("f", 0) + fn("g", 0);
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": before });
    git(dir, "add", "-A");
    const elseBlock = (line: number, status: string) => ({ file: "src/a.ts", line, col: 10, endLine: line + 2, endCol: 4, mutator: "BlockStatement", replacement: "{}", status });
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Survived")], { "src/a.ts": before })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:11/.exec(run.stdout)![1]!;
    const after = fn("f", 0) + fn("g", 5);
    write(dir, { "src/a.ts": after });
    const fake = fakeStryker(strykerJson(dir, [elseBlock(4, "Killed")], { "src/a.ts": after }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /src\/a\.ts has `\{ return 0; \}` only where the lines just above it differ from when it was shown/);
    assert.equal(fake.calls().length, 0, "nothing to send to Stryker");
  });

  it("finds the shown block by the lines above it when another copy changed and a new copy was added", () => {
    const fn = (name: string, b: number) => `export function ${name}(x: number) {\n  if (x) {\n    return 1;\n  } else {\n    return ${b};\n  }\n}\n`;
    const before = fn("f", 0) + fn("g", 0);
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": before });
    git(dir, "add", "-A");
    const elseBlock = (line: number, status: string) => ({ file: "src/a.ts", line, col: 10, endLine: line + 2, endCol: 4, mutator: "BlockStatement", replacement: "{}", status });
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Survived")], { "src/a.ts": before })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:11/.exec(run.stdout)![1]!;
    const after = fn("f", 5) + fn("g", 0) + fn("h", 0);
    write(dir, { "src/a.ts": after });
    const fake = fakeStryker(strykerJson(dir, [elseBlock(11, "Survived"), elseBlock(18, "Killed")], { "src/a.ts": after }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /the mutant on src\/a\.ts:11 still survives/);
    assert.deepEqual((fake.calls()[0]!.config as { mutate: string[] }).mutate, ["src/a.ts:11-13"]);
  });

  it("follows the shown block when identical blocks swap places", () => {
    const fn = (name: string) => `export function ${name}(x: number) {\n  if (x) {\n    return 1;\n  } else {\n    return 0;\n  }\n}\n`;
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": fn("f") + fn("g") });
    git(dir, "add", "-A");
    const elseBlock = (line: number, status: string) => ({ file: "src/a.ts", line, col: 10, endLine: line + 2, endCol: 4, mutator: "BlockStatement", replacement: "{}", status });
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Survived")], { "src/a.ts": fn("f") + fn("g") })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:11/.exec(run.stdout)![1]!;
    const swapped = fn("g").replace("return 1;\n", "return 1;\n\n") + fn("f");
    write(dir, { "src/a.ts": swapped });
    const fake = fakeStryker(strykerJson(dir, [elseBlock(5, "Survived"), elseBlock(12, "Killed")], { "src/a.ts": swapped }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /the mutant on src\/a\.ts:5 \(shown as line 11; the code moved\) still survives/);
    assert.deepEqual((fake.calls()[0]!.config as { mutate: string[] }).mutate, ["src/a.ts:5-7"], "a blank line above the block does not count");
  });

  it("checks every copy when identical copies also have identical lines above them, and records killed only when each is caught", () => {
    const fn = `export function f(x: number) {\n  if (x) {\n    return 1;\n  } else {\n    return 0;\n  }\n}\n`;
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": fn + fn });
    git(dir, "add", "-A");
    const elseBlock = (line: number, status: string) => ({ file: "src/a.ts", line, col: 10, endLine: line + 2, endCol: 4, mutator: "BlockStatement", replacement: "{}", status });
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Survived")], { "src/a.ts": fn + fn })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:11/.exec(run.stdout)![1]!;
    const half = fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Survived")], { "src/a.ts": fn + fn }));
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: half.bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /the mutant on src\/a\.ts:11 \(one of 2 identical copies that cannot be told apart, so each must be caught\) still survives/);
    assert.deepEqual((half.calls()[0]!.config as { mutate: string[] }).mutate, ["src/a.ts:4-6", "src/a.ts:11-13"]);
    const oneGone = fakeStryker(strykerJson(dir, [elseBlock(4, "Killed")], { "src/a.ts": fn + fn }));
    const gone = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: oneGone.bin }, dir, "answer", id, "killed");
    assert.equal(gone.status, 2, gone.stdout);
    assert.match(gone.stderr, /Stryker made no such mutant in `\{ return 0; \}` any more \(checked src\/a\.ts line 11\)/);
    const both = fakeStryker(strykerJson(dir, [elseBlock(4, "Killed"), elseBlock(11, "Killed")], { "src/a.ts": fn + fn }));
    const ok = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: both.bin }, dir, "answer", id, "killed");
    assert.equal(ok.status, 0, ok.stderr);
  });

  for (const [name, edit] of [
    ["the shown copy is deleted", (one: string, two: string) => one],
    ["a line is added just above the shown copy", (one: string, two: string) => one + two.replace("  if (x) {", "  const b = 2;\n  if (x) {")],
  ] as const) {
    it(`refuses when the copies with the same lines above it change in number: ${name}`, () => {
      const fn = (name: string) => `export function ${name}(x: number) {\n  const a = 1;\n  if (x) {\n    return a;\n  } else {\n    return 0;\n  }\n}\n`;
      const before = fn("f").replace("export function f", "export function g") + fn("g");
      const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
      write(dir, { "src/a.ts": before });
      git(dir, "add", "-A");
      const elseBlock = (line: number, status: string) => ({ file: "src/a.ts", line, col: 10, endLine: line + 2, endCol: 4, mutator: "BlockStatement", replacement: "{}", status });
      const state = scratch("mutants-state-");
      const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [elseBlock(5, "Killed"), elseBlock(13, "Survived")], { "src/a.ts": before })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
      const id = /mutant (m[0-9a-f]{7}): src\/a\.ts:13/.exec(run.stdout)![1]!;
      const after = edit(fn("g"), fn("g"));
      write(dir, { "src/a.ts": after });
      const fake = fakeStryker(strykerJson(dir, [elseBlock(5, "Killed")], { "src/a.ts": after }));
      const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fake.bin }, dir, "answer", id, "killed");
      assert.equal(r.status, 2, r.stdout);
      assert.match(r.stderr, /has 1 copy of `\{ return 0; \}` with the same lines above it now \(2 when it was shown\)/);
      assert.equal(fake.calls().length, 0);
    });
  }

  it("checks the same copy of a mutant that appears twice on one line", () => {
    const src = "export function g(f: any, a: any, b: any) {\n  return [f(a, []), f(b, [])];\n}\n";
    const dir = repo({ "src/a.ts": BASE_SRC, ".code-hygiene.json": JSON.stringify({ mutants: { test: "true" } }) });
    write(dir, { "src/a.ts": src });
    git(dir, "add", "-A");
    const line = src.split("\n")[1]!;
    const first = line.indexOf("[]") + 1;
    const second = line.lastIndexOf("[]") + 1;
    const pair = (a: string, b: string) => [
      { file: "src/a.ts", line: 2, col: first, endCol: first + 2, mutator: "ArrayDeclaration", replacement: '["Stryker was here"]', status: a },
      { file: "src/a.ts", line: 2, col: second, endCol: second + 2, mutator: "ArrayDeclaration", replacement: '["Stryker was here"]', status: b },
    ];
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, pair("Killed", "Survived"), { "src/a.ts": src })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}):/.exec(run.stdout)![1]!;
    const r = cliWith({ CODE_HYGIENE_STATE: state, CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, pair("Killed", "Survived"), { "src/a.ts": src })).bin }, dir, "answer", id, "killed");
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /the mutant on src\/\S+:\d+ still survives/);
  });

  it("keeps mutants from earlier runs answerable after a new run", () => {
    const { dir, state, id } = shownRun();
    cliWith({ CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [], { "src/a.ts": CHANGED_SRC })).bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const r = cliWith({ CODE_HYGIENE_STATE: state }, dir, "answer", id, "changed");
    assert.equal(r.status, 0, r.stderr);
  });

  it("refuses a killed answer when the mutant still survives, the tests fail, the line is gone, or Stryker cannot run", () => {
    const refused = (pattern: RegExp, env: NodeJS.ProcessEnv, test = "true", edit?: string) => {
      const { dir, state, id } = shownRun(test);
      if (edit !== undefined) write(dir, { "src/a.ts": edit });
      const r = cliWith({ CODE_HYGIENE_STATE: state, ...env }, dir, "answer", id, "killed");
      assert.equal(r.status, 2, r.stdout);
      assert.match(r.stderr, pattern);
      assert.deepEqual(logLines(r.log), []);
    };
    const dir = changedRepo();
    refused(/the mutant on src\/a\.ts:2 still survives: no test in `true` fails with it\. Check that your test is in that command and asserts the result this line affects\. After 3 tries, answer not-useful <reason>/, { CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, target("Survived"), { "src/a.ts": CHANGED_SRC })).bin });
    refused(/the tests fail on the current code \(exit 1\); fix them, then answer killed\. Run `false` to see the failure/, { CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, target("Killed"), { "src/a.ts": CHANGED_SRC })).bin }, "false");
    refused(/src\/a\.ts no longer has the line `if \(x > 0\) return 1;`; if this mutant made you change the code, answer changed; otherwise run --mutants again: if it shows this mutant again, answer the id it gives/, { CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [], { "src/a.ts": BASE_SRC })).bin }, "true", BASE_SRC);
    refused(/Stryker made no such mutant in `x > 0` any more \(checked src\/a\.ts line 2\)/, { CODE_HYGIENE_STRYKER: fakeStryker(strykerJson(dir, [], { "src/a.ts": CHANGED_SRC })).bin });
    refused(/could not check: Stryker exited with 1/, { CODE_HYGIENE_STRYKER: fakeStryker({ exit: 1, output: "boom\n" }).bin });
  });

  it("refuses an unknown id, an unknown answer, not-useful without a known reason, and other without --why", () => {
    const { dir, state, id } = shownRun();
    const bad = (pattern: RegExp, ...args: string[]) => {
      const r = cliWith({ CODE_HYGIENE_STATE: state }, dir, "answer", ...args);
      assert.equal(r.status, 2);
      assert.match(r.stderr, pattern);
      assert.deepEqual(logLines(r.log), []);
    };
    bad(/no mutant m0000000 in the saved mutants of this repo/, "m0000000", "killed");
    bad(/answer must be killed, changed or not-useful/, id, "fixed");
    bad(/not-useful needs a reason: equivalent, message-text/, id, "not-useful");
    bad(/not-useful needs a reason: /, id, "not-useful", "boring");
    bad(/"other" needs --why "<text>"/, id, "not-useful", "other");
    bad(/put the explanation in --why "<text>", not after the reason/, id, "not-useful", "timing", "the", "delay", "is", "fixed");
    bad(/"equivalent" needs --why "<one line: why no test through the code's normal inputs can tell the mutant from the original>"/, id, "not-useful", "equivalent");
  });
});

describe("code-hygiene answers", () => {
  it("counts useful answers per mutator, per reason and per agent, and skipped mutants per rule", () => {
    const at = (answer: string, mutator: string, agent: string, reason?: string) => ({ source: "code-hygiene answer", answer, agent, mutant: { mutator }, ...(reason ? { reason } : {}) });
    const text = answersTable([
      at("killed", "ConditionalExpression", "a"),
      at("changed", "ConditionalExpression", "a"),
      at("not-useful", "StringLiteral", "b", "message-text"),
      at("killed", "StringLiteral", "b"),
      { source: "code-hygiene", mutants: { ignoredByRule: { logging: 2, "message-text": 1 } } },
      { source: "code-hygiene", mutants: { ignoredByRule: { logging: 1 } } },
      { source: "code-hygiene", findings: 0 },
    ]);
    assert.match(text, /ConditionalExpression\s+2\s+0\s+100%/);
    assert.match(text, /StringLiteral\s+1\s+1\s+50%/);
    assert.match(text, /message-text\s+1/);
    assert.match(text, /a\s+2\s+0\s+0%/);
    assert.match(text, /b\s+2\s+1\s+50%/);
    assert.match(text, /logging\s+3/);
  });
});

const babel = (() => {
  if (!STRYKER) return undefined;
  const modules = join(dirname(dirname(realpathSync(STRYKER))), "lib", "stryker", "node_modules");
  const req = createRequire(join(modules, "noop.js"));
  const traverse = req("@babel/traverse");
  return { parse: req("@babel/parser").parse, traverse: traverse.default ?? traverse };
})();
const needsBabel = { skip: babel ? false : "CODE_HYGIENE_STRYKER is not set (the code-hygiene wrapper sets it)" };

function skipped(code: string, disabled: string[] = []): string[] {
  const ast = babel!.parse(code, { sourceType: "module", plugins: ["typescript"] });
  const ignorer = makeIgnorer(new Set(disabled));
  const out: string[] = [];
  babel!.traverse(ast, {
    enter(path: { node: { loc: { start: { line: number } } }; skip: () => void }) {
      const why = ignorer.shouldIgnore(path);
      if (why) {
        out.push(`${path.node.loc.start.line} ${why.split(":")[0]}`);
        path.skip();
      }
    },
  });
  return out;
}

describe("suppression rules", () => {
  const cases: [string, string, string[]][] = [
    ["logging", 'console.debug("a", x + 1);\nlogger.warn(`b ${y}`);\nlog.info(z);', ["1 logging", "2 logging", "3 logging"]],
    ["logging keeps output and ledger writes", 'console.log("a");\nconsole.error(x);\nthis.log({ kind: "read" });\nlog(entry);', ["1 message-text"]],
    ["quiet-block", "try { work(); } finally { if (fd !== undefined) closeSync(fd); }", ["1 quiet-block"]],
    ["time-value", "const opts = { timeoutMs: 30 * 1000 };\nsetTimeout(run, 5 * 60);\nconst graceMs = 2 * 1000;", ["1 time-value", "2 time-value", "3 time-value"]],
    ["time-value keeps logic and other numbers", "const opts = { timeout: opts.timeoutMs ?? limit };\nconst items = n * 2;", []],
    ["env-default", 'const home = process.env.HOME ?? "/tmp";\nconst base = env.BASE || "main";', ["1 env-default", "2 env-default"]],
    ["tuning-constant", "const LINT_BATCH = 10 * 10;\nexport const USE_NEW = true;\nconst MARKER = '## L-';", ["1 tuning-constant", "2 tuning-constant"]],
    ["capacity", "const s = new Writable({ highWaterMark: 16 * 1024 });\nspawnSync(c, a, { maxBuffer: 64 * 1024 });", ["1 capacity"]],
    ["cleanup", "child.unref();\nclearTimeout(t);\nfs.closeSync(fd);", ["1 cleanup", "2 cleanup", "3 cleanup"]],
    ["temp-cleanup only in finally", "try { a(); } finally { rmSync(work, { recursive: true, force: true }); b(); }\nrmSync(out, { recursive: true });", ["1 temp-cleanup"]],
    ["assert", "assert(x > 0);\nassert.equal(a, b);\ninvariant(ok);", ["1 assert", "2 assert", "3 assert"]],
    ["main-guard", "if (import.meta.main) main();\nif (process.argv[1] === file) main();", ["1 main-guard", "2 main-guard"]],
    ["message-text", 'throw new UsageError(`bad ${name}`);\ndeps.stdout("done\\n");\nprocess.stderr.write(`x`);', ["1 message-text", "2 message-text", "3 message-text"]],
    ["message-text keeps logic in arguments", 'console.log(n > 0 ? "a" : "b");\nthrow new Error(pick(x));\nnotes.push(`lint: ${x}`);', []],
    ["encoding", 'readFileSync(p, "utf8");\nexecFileSync(c, a, { encoding: "utf8" });\nconst s = "utf8";', ["1 encoding", "2 encoding"]],
    ["equivalent-catch", "for (const n of names) {\n  try { load(n); } catch { continue; }\n}\nfunction g() { try { return a(); } catch { return undefined; } }", ["2 equivalent-catch", "4 equivalent-catch"]],
    ["equivalent-catch keeps return false and continue that skips work", "function h() { try { return a(); } catch { return false; } }\nfor (const n of xs) { try { a(); } catch { continue; } b(n); }", []],
    ["equivalent-catch keeps a return that skips later code", 'function f(a, out) { try { a(); } catch { return; } out.push("ran"); }', []],
    ["logging keeps error and fatal logs", "logger.error(x);\nlog.fatal(y);\nlog.log(z);", []],
  ];
  for (const [name, code, expected] of cases) {
    it(name, needsBabel, () => assert.deepEqual(skipped(code), expected));
  }

  it("a switched-off rule skips nothing", needsBabel, () => {
    assert.deepEqual(skipped("log.info(x);", ["logging"]), []);
    assert.deepEqual(skipped('console.debug("a");', ["logging"]), ["1 message-text"]);
  });

  it("every rule has an id that .code-hygiene.json can switch off", () => {
    assert.deepEqual(RULE_IDS, ["logging", "quiet-block", "time-value", "env-default", "tuning-constant", "capacity", "cleanup", "temp-cleanup", "assert", "main-guard", "message-text", "encoding", "equivalent-catch"]);
  });
});

describe("code-hygiene --mutants with the real Stryker", { skip: STRYKER ? false : "CODE_HYGIENE_STRYKER is not set" }, () => {
  it("finds an untested branch on a changed line and skips a log call", () => {
    const dir = repo({
      "package.json": '{ "type": "module" }\n',
      "src/sign.js": "export function sign(x) {\n  return x;\n}\n",
      "test/sign.test.js": 'import assert from "node:assert";\nimport { test } from "node:test";\nimport { sign } from "../src/sign.js";\ntest("sign", () => assert.equal(sign(5), 1));\n',
      ".code-hygiene.json": JSON.stringify({ mutants: { test: "node --test", workers: 1 } }),
    });
    write(dir, { "src/sign.js": 'export function sign(x) {\n  console.debug("sign", x);\n  if (x > 0) return 1;\n  return x;\n}\n' });
    git(dir, "add", "-A");
    const r = cliWith({ CODE_HYGIENE_STRYKER: STRYKER }, dir, "--mutants", "--staged");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const n = notes(r.stdout);
    assert.ok(n.some((l) => /^mutant m[0-9a-f]{7}: src\/sign\.js:3 \[/.test(l)), n.join("\n"));
    assert.ok(n.some((l) => /skipped by rules \(.*logging 2/.test(l)), n.join("\n"));
    assert.ok(!n.some((l) => l.includes("src/sign.js:2")), n.join("\n"));
    assert.ok(n.some((l) => /^mutants: \d+ of \d+ survived/.test(l)) && !n.some((l) => l.startsWith("mutants: no mutant was caught")), n.join("\n"));
    assert.equal(git(dir, "status", "--porcelain", "--untracked-files=all").split("\n").filter((l) => l && !l.startsWith("A ") && !l.startsWith("M ")).length, 0);
    assert.equal(typeof logLines(r.log)[0].mutants.estimateSeconds, "number");
  });

  it("accepts a killed answer only after a test that fails with the mutant is added", () => {
    const dir = repo({
      "package.json": '{ "type": "module" }\n',
      "src/sign.js": "export function sign(x) {\n  return x;\n}\n",
      "test/sign.test.js": 'import assert from "node:assert";\nimport { test } from "node:test";\nimport { sign } from "../src/sign.js";\ntest("sign", () => assert.equal(sign(5), 1));\n',
      ".code-hygiene.json": JSON.stringify({ mutants: { test: "node --test", workers: 1 } }),
    });
    write(dir, { "src/sign.js": "export function sign(x) {\n  if (x > 0) return 1;\n  return x;\n}\n" });
    git(dir, "add", "-A");
    const state = scratch("mutants-state-");
    const run = cliWith({ CODE_HYGIENE_STRYKER: STRYKER, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}): src\/sign\.js:2 \[ConditionalExpression\] `x > 0` -> `true`/.exec(run.stdout)?.[1];
    assert.ok(id, run.stdout);
    const early = cliWith({ CODE_HYGIENE_STRYKER: STRYKER, CODE_HYGIENE_STATE: state }, dir, "answer", id, "killed");
    assert.equal(early.status, 2, early.stdout);
    assert.match(early.stderr, /the mutant on src\/\S+:\d+ still survives/);
    write(dir, { "test/sign.test.js": 'import assert from "node:assert";\nimport { test } from "node:test";\nimport { sign } from "../src/sign.js";\ntest("sign", () => assert.equal(sign(5), 1));\ntest("negative", () => assert.equal(sign(-2), -2));\n' });
    const late = cliWith({ CODE_HYGIENE_STRYKER: STRYKER, CODE_HYGIENE_STATE: state }, dir, "answer", id, "killed");
    assert.equal(late.status, 0, late.stdout + late.stderr);
    assert.equal(logLines(late.log)[0].checked.status, "Killed");
  });

  it("stops before testing mutants when the real estimate is over the budget", () => {
    const dir = repo({
      "package.json": '{ "type": "module" }\n',
      "src/sign.js": "export function sign(x) {\n  return x;\n}\n",
      "test/sign.test.js": 'import assert from "node:assert";\nimport { test } from "node:test";\nimport { sign } from "../src/sign.js";\ntest("sign", () => assert.equal(sign(5), 1));\n',
      ".code-hygiene.json": JSON.stringify({ mutants: { test: "node --test", workers: 1 } }),
    });
    write(dir, { "src/sign.js": "export function sign(x) {\n  if (x > 0) return 1;\n  return x;\n}\n" });
    git(dir, "add", "-A");
    const r = cliWith({ CODE_HYGIENE_STRYKER: STRYKER, CODE_HYGIENE_MUTANT_BUDGET_MS: "1" }, dir, "--mutants", "--staged");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(notes(r.stdout).some((l) => /^mutants not checked: even the \d+ ConditionalExpression mutants would take about/.test(l)), r.stdout);
  });
});
