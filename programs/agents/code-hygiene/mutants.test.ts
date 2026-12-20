import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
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

type FakeMutant = { file: string; line: number; col?: number; mutator: string; replacement?: string; status: string; reason?: string; endCol?: number };

function strykerJson(root: string, mutants: FakeMutant[], sources: Record<string, string>): StrykerReport {
  const files: StrykerReport["files"] = {};
  for (const [file, source] of Object.entries(sources)) files[file] = { source, mutants: [] };
  mutants.forEach((m, i) => {
    const col = m.col ?? 1;
    files[m.file]!.mutants.push({ id: String(i), mutatorName: m.mutator, replacement: m.replacement ?? "x", status: m.status, ...(m.reason ? { statusReason: m.reason } : {}), location: { start: { line: m.line, column: col }, end: { line: m.line, column: m.endCol ?? col + 3 } } });
  });
  void root;
  return { files };
}

function fakeStryker(report: StrykerReport | "slow" | { exit: number; output: string }): { bin: string; seen: string } {
  const dir = scratch("fake-stryker-");
  const seen = join(dir, "seen.json");
  const bin = join(dir, "stryker");
  const data = join(dir, "report.json");
  writeFileSync(data, JSON.stringify(report));
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), config, cwd: process.cwd(), disable: process.env.CODE_HYGIENE_MUTANT_DISABLE ?? null, pid: process.pid }));
const report = JSON.parse(fs.readFileSync(${JSON.stringify(data)}, "utf8"));
if (report === "slow") { require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" }); setTimeout(() => {}, 30000); }
else if (report.exit !== undefined) { process.stdout.write(report.output); process.exit(report.exit); }
else fs.writeFileSync(config.jsonReporter.fileName, JSON.stringify(report));
`,
  );
  chmodSync(bin, 0o755);
  return { bin, seen };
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

  it("gives a mutant the same id when its line moves, and different mutants different ids", () => {
    const one = summarize(strykerJson("/r", [{ file: "src/a.ts", line: 2, mutator: "ConditionalExpression", replacement: "true", status: "Survived" }], { "src/a.ts": "x\nif (a) b();\n" }), "/r").shown[0]!;
    const moved = summarize(strykerJson("/r", [{ file: "src/a.ts", line: 4, mutator: "ConditionalExpression", replacement: "true", status: "Survived" }], { "src/a.ts": "x\ny\nz\nif (a) b();\n" }), "/r").shown[0]!;
    const other = summarize(strykerJson("/r", [{ file: "src/a.ts", line: 2, mutator: "ConditionalExpression", replacement: "false", status: "Survived" }], { "src/a.ts": "x\nif (a) b();\n" }), "/r").shown[0]!;
    assert.match(one.id, /^m[0-9a-f]{7}$/);
    assert.equal(one.id, moved.id);
    assert.notEqual(one.id, other.id);
  });

  it("reads files that Stryker names with absolute paths", () => {
    const r = strykerJson("/r", [{ file: "/r/src/a.ts", line: 1, mutator: "BlockStatement", status: "Survived" }], { "/r/src/a.ts": "x\n" });
    assert.equal(summarize(r, "/r").shown[0]!.file, "src/a.ts");
  });
});

describe("mutants settings in .code-hygiene.json", () => {
  it("accepts a test command, rules to switch off, a repo rules file, a time limit and workers", () => {
    assert.deepEqual(readMutantConfig({ test: "npm test", disable: ["message-text"], rules: "lint/mutants.mjs", timeoutMinutes: 10, workers: 3 }, "x"), { test: "npm test", disable: ["message-text"], rules: "lint/mutants.mjs", timeoutMinutes: 10, workers: 3 });
    assert.deepEqual(readMutantConfig(undefined, "x"), { disable: [], timeoutMinutes: 30, workers: 2 });
  });

  it("refuses unknown keys, unknown rule ids, empty commands, paths outside the repo and bad numbers", () => {
    assert.throws(() => readMutantConfig({ tests: "x" }, "x"), /unknown key tests/);
    assert.throws(() => readMutantConfig({ disable: ["logs"] }, "x"), /unknown rule logs .*logging/);
    assert.throws(() => readMutantConfig({ test: " " }, "x"), /"test" must be a command/);
    assert.throws(() => readMutantConfig({ rules: "../x.mjs" }, "x"), /"rules" must be a path inside the repo/);
    assert.throws(() => readMutantConfig({ rules: "/etc/x.mjs" }, "x"), /"rules" must be a path inside the repo/);
    assert.throws(() => readMutantConfig({ timeoutMinutes: 0 }, "x"), /"timeoutMinutes" must be a whole number from 1 to 240/);
    assert.throws(() => readMutantConfig({ workers: 9 }, "x"), /"workers" must be a whole number from 1 to 4/);
    assert.throws(() => readMutantConfig("npm test", "x"), /must be an object/);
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
    const [line] = logLines(r.log);
    assert.equal(line.source, "code-hygiene");
    assert.equal(line.mode, "staged");
    assert.equal(line.mutants.survived, 1);
    assert.equal(line.mutants.shown, 1);
    assert.deepEqual(line.mutants.ignoredByRule, { "message-text": 1 });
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

  it("reports a Stryker failure with the end of its output", () => {
    const dir = changedRepo();
    const { bin } = fakeStryker({ exit: 1, output: "line 1\nERROR There were failed tests in the initial test run.\n" });
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin }, dir, "--mutants", "--staged");
    assert.equal(r.status, 0);
    assert.ok(notes(r.stdout).some((l) => l.startsWith("mutants not checked: Stryker exited with 1: ") && l.includes("failed tests in the initial test run")), r.stdout);
  });

  it("runs one mutation run at a time on the machine, and takes over a lock whose process is gone", () => {
    const dir = changedRepo();
    const state = scratch("mutants-state-");
    const live = spawnSync("sh", ["-c", "sleep 20 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(state, "mutants.lock"), live);
    const { bin, seen } = fakeStryker(strykerJson(dir, [], { "src/a.ts": CHANGED_SRC }));
    const busy = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    assert.ok(notes(busy.stdout).includes(`mutants not checked: another mutation run is going (pid ${live}); run it again when it ends`), busy.stdout);
    assert.ok(!existsSync(seen));
    process.kill(Number(live));
    writeFileSync(join(state, "mutants.lock"), "999999");
    const free = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    assert.ok(existsSync(seen), free.stdout);
    assert.ok(!existsSync(join(state, "mutants.lock")));
  });

  it("stops Stryker and its children at the time limit, and says so", () => {
    const dir = changedRepo();
    const { bin, seen } = fakeStryker("slow");
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_MUTANT_TIMEOUT_MS: "1500" }, dir, "--mutants", "--staged");
    assert.ok(notes(r.stdout).includes("mutants not checked: Stryker took longer than 1.5 s and was stopped"), r.stdout);
    const pid = JSON.parse(readFileSync(seen, "utf8")).pid;
    assert.throws(() => process.kill(pid, 0));
  });
});

describe("code-hygiene answer", () => {
  function shownRun() {
    const dir = changedRepo();
    const state = scratch("mutants-state-");
    const { bin } = fakeStryker(strykerJson(dir, [{ file: "src/a.ts", line: 2, col: 7, mutator: "ConditionalExpression", replacement: "true", status: "Survived", endCol: 12 }], { "src/a.ts": CHANGED_SRC }));
    const r = cliWith({ CODE_HYGIENE_STRYKER: bin, CODE_HYGIENE_STATE: state }, dir, "--mutants", "--staged");
    const id = /mutant (m[0-9a-f]{7}):/.exec(r.stdout)![1]!;
    return { dir, state, id };
  }

  it("records killed, changed and not-useful answers with the mutant's details in the run log", () => {
    const { dir, state, id } = shownRun();
    for (const args of [["killed"], ["changed"], ["not-useful", "equivalent", "--why", "x is never 0 here"]]) {
      const r = cliWith({ CODE_HYGIENE_STATE: state, MEM_AGENT: "tester" }, dir, "answer", id, ...args);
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

  it("refuses an unknown id, an unknown answer, not-useful without a known reason, and other without --why", () => {
    const { dir, state, id } = shownRun();
    const bad = (pattern: RegExp, ...args: string[]) => {
      const r = cliWith({ CODE_HYGIENE_STATE: state }, dir, "answer", ...args);
      assert.equal(r.status, 2);
      assert.match(r.stderr, pattern);
      assert.deepEqual(logLines(r.log), []);
    };
    bad(/no mutant m0000000 in the last --mutants run of this repo/, "m0000000", "killed");
    bad(/answer must be killed, changed or not-useful/, id, "fixed");
    bad(/not-useful needs a reason: equivalent, message-text/, id, "not-useful");
    bad(/not-useful needs a reason: /, id, "not-useful", "boring");
    bad(/"other" needs --why "<text>"/, id, "not-useful", "other");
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
  });
});
