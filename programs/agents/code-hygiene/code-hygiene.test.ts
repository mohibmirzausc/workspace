import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { addedLines, formatReport, runHygiene } from "./code-hygiene.ts";

const CLI = join(import.meta.dirname, "code-hygiene.ts");
const scratchLog = () => join(mkdtempSync(join(tmpdir(), "code-hygiene-log-")), "runs.jsonl");
const IDENTITY_ENV = ["MEM_AGENT", "MEM_SESSION", "PI_SESSION_ID", "PI_SUBAGENT_PARENT_SESSION", "PI_CODING_AGENT", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID"];
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !IDENTITY_ENV.includes(k)));
const cliWith = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", CLI, ...args], { cwd, encoding: "utf8", env: { ...cleanEnv(), CODE_HYGIENE_LOG: scratchLog(), ...env } });
const cli = (cwd: string, ...args: string[]) => cliWith({}, cwd, ...args);
const logLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "code-hygiene-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const helper = (name: string) => `export function ${name}(items: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = item.trim().toLowerCase();
    if (key.length === 0) continue;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(sorted.slice(0, 10));
}
`;

const ids = (r: ReturnType<typeof runHygiene>) => r.findings.map((f) => f.id).sort();

describe("addedLines", () => {
  it("reads the added line ranges of each file from a zero-context diff", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -3,0 +4,2 @@",
      "+x",
      "+y",
      "@@ -10 +12 @@",
      "-old",
      "+new",
      "@@ -20,3 +23,0 @@",
      "diff --git a/gone.ts b/gone.ts",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
    ].join("\n");
    assert.deepEqual(addedLines(diff), new Map([["a.ts", [[4, 5], [12, 12]]]]));
  });
});

describe("runHygiene", () => {
  it("full mode reports global rule hits anywhere in the repo", () => {
    const dir = repo({ "src/a.ts": 'import { execSync } from "node:child_process";\nexecSync("ls");\n' });
    const r = runHygiene({ cwd: dir });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(ids(r), ["no-exec-sync"]);
    assert.equal(r.findings[0]?.layer, "global");
    assert.equal(r.findings[0]?.file, "src/a.ts");
    assert.equal(r.findings[0]?.line, 2);
  });

  it("staged mode reports only hits on lines the change adds", () => {
    const dir = repo({ "src/a.ts": 'import { execSync } from "node:child_process";\nexecSync("ls");\n' });
    write(dir, { "src/a.ts": 'import { execSync } from "node:child_process";\nexecSync("ls");\neval("1");\n' });
    git(dir, "add", "-A");
    assert.deepEqual(ids(runHygiene({ cwd: dir, mode: "staged" })), ["no-eval"]);
  });

  it("base mode compares against the merge base with a ref", () => {
    const dir = repo({ "src/a.ts": 'eval("old");\n' });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/b.ts": 'eval("new");\n' });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main" });
    assert.deepEqual(r.findings.map((f) => f.file), ["src/b.ts"]);
  });

  it(".code-hygiene.json can switch off a global rule", () => {
    const dir = repo({ "src/a.ts": 'eval("1");\n', ".code-hygiene.json": '{ "disable": ["no-eval"] }\n' });
    assert.deepEqual(runHygiene({ cwd: dir }).findings, []);
  });

  it("an unknown key in .code-hygiene.json is a setup error", () => {
    const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": '{ "disabel": ["no-eval"] }\n' });
    const r = runHygiene({ cwd: dir });
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0] ?? "", /disabel/);
  });

  it("runs the repo's own ast-grep rules and their tests", () => {
    const dir = repo({
      "src/a.ts": "legacyCall(1);\n",
      "sgconfig.yml": "ruleDirs:\n  - lint/rules\ntestConfigs:\n  - testDir: lint/tests\n",
      "lint/rules/no-legacy.yml": "id: no-legacy\nlanguage: typescript\nseverity: error\nmessage: use modernCall\nrule:\n  pattern: legacyCall($$$)\n",
      "lint/tests/no-legacy-test.yml": "id: no-legacy\nvalid:\n  - |\n    modernCall(1)\ninvalid:\n  - |\n    legacyCall(1)\n",
    });
    const r = runHygiene({ cwd: dir });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.findings.map((f) => `${f.layer}:${f.id}`), ["repo:no-legacy"]);
  });

  it("a failing repo rule test is a setup error", () => {
    const dir = repo({
      "src/a.ts": "export const a = 1;\n",
      "sgconfig.yml": "ruleDirs:\n  - lint/rules\ntestConfigs:\n  - testDir: lint/tests\n",
      "lint/rules/no-legacy.yml": "id: no-legacy\nlanguage: typescript\nseverity: error\nmessage: m\nrule:\n  pattern: legacyCall($$$)\n",
      "lint/tests/no-legacy-test.yml": "id: no-legacy\nvalid:\n  - |\n    legacyCall(1)\ninvalid: []\n",
    });
    const r = runHygiene({ cwd: dir });
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0] ?? "", /ast-grep test/);
  });

  it("staged mode reports a new copy of existing code, with both places", () => {
    const dir = repo({ "src/a.ts": helper("topWords") });
    write(dir, { "src/b.ts": helper("topTerms") });
    git(dir, "add", "-A");
    const r = runHygiene({ cwd: dir, mode: "staged" });
    assert.deepEqual(ids(r), ["duplicate"]);
    assert.match(r.findings[0]?.message ?? "", /src\/a\.ts:\d+-\d+/);
    assert.equal(r.findings[0]?.file, "src/b.ts");
  });

  it("staged mode ignores copies the change does not touch", () => {
    const dir = repo({ "src/a.ts": helper("topWords"), "src/b.ts": helper("topTerms") });
    write(dir, { "src/c.ts": "export const c = 1;\n" });
    git(dir, "add", "-A");
    assert.deepEqual(runHygiene({ cwd: dir, mode: "staged" }).findings, []);
  });

  it("full mode fails on duplication above the repo's jscpd threshold", () => {
    const dir = repo({
      "src/a.ts": helper("topWords"),
      "src/b.ts": helper("topTerms"),
      ".jscpd.json": '{ "path": ["src"], "minTokens": 30, "threshold": 1 }\n',
    });
    const r = runHygiene({ cwd: dir });
    assert.deepEqual(ids(r), ["duplicate-threshold"]);
    assert.match(r.findings[0]?.message ?? "", /over the threshold of 1%/);
  });

  it("full mode without a threshold reports copies without failing on them", () => {
    const dir = repo({ "src/a.ts": helper("topWords"), "src/b.ts": helper("topTerms") });
    const r = runHygiene({ cwd: dir });
    assert.deepEqual(r.findings, []);
    assert.equal(r.notes.length, 2);
    assert.match(r.notes[0] ?? "", /1 copy/);
    assert.match(r.notes[1] ?? "", /^copy: /);
  });

  it("a missing tool is a setup error", () => {
    const dir = repo({ "src/a.ts": "export const a = 1;\n" });
    const r = runHygiene({ cwd: dir, env: { ...process.env, PATH: "/usr/bin:/bin" } });
    assert.match(r.errors.join("\n"), /ast-grep not found on PATH/);
  });

  it("outside a git repo is a setup error", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-hygiene-nogit-"));
    assert.match(runHygiene({ cwd: dir }).errors.join("\n"), /not inside a git repository/);
  });
});

describe("change modes read the diff correctly", () => {
  it("checks staged files whose names have spaces, non-ASCII letters or a leading dash", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    write(dir, { "sp ace.ts": 'eval("1");\n', "é.ts": 'eval("2");\n', "--off": "x\n", "b.ts": 'eval("3");\n', 'q"t\tx.ts': 'eval("4");\n' });
    git(dir, "add", "-A");
    assert.deepEqual(runHygiene({ cwd: dir, mode: "staged" }).findings.map((f) => f.file).sort(), ["b.ts", 'q"t\tx.ts', "sp ace.ts", "é.ts"]);
  });

  it("does not take an added line that starts with '++ ' for a file header", () => {
    const body = (mid: string, end: string) => ["export const a = 1;", mid, ...Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i};`), end, ""].join("\n");
    const dir = repo({ "a.ts": body("let x = 0;", "export const z = 0;") });
    write(dir, { "a.ts": body("++ x;", 'eval("1");') });
    git(dir, "add", "-A");
    assert.deepEqual(ids(runHygiene({ cwd: dir, mode: "staged" })), ["no-eval"]);
  });

  for (const setting of ["diff.mnemonicPrefix", "diff.noprefix"]) {
    it(`ignores the user's ${setting} setting`, () => {
      const dir = repo({ "b/a.ts": "export const a = 1;\n" });
      git(dir, "config", setting, "true");
      write(dir, { "b/a.ts": 'export const a = 1;\neval("1");\n' });
      git(dir, "add", "-A");
      assert.deepEqual(runHygiene({ cwd: dir, mode: "staged" }).findings.map((f) => `${f.id}:${f.file}`), ["no-eval:b/a.ts"]);
    });
  }

  it("base mode includes untracked files", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    write(dir, { "new.ts": 'eval("1");\n' });
    assert.deepEqual(runHygiene({ cwd: dir, mode: "base", base: "main" }).findings.map((f) => f.file), ["new.ts"]);
  });

  it("staged mode refuses staged files that also have unstaged edits", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    write(dir, { "a.ts": 'export const a = 1;\neval("1");\n' });
    git(dir, "add", "-A");
    write(dir, { "a.ts": 'export const b = 0;\nexport const a = 1;\neval("1");\n' });
    assert.match(runHygiene({ cwd: dir, mode: "staged" }).errors.join("\n"), /unstaged changes in a\.ts/);
  });
});

describe("untrusted repo configuration", () => {
  it("refuses a repo sgconfig.yml with customLanguages, which would load a native library", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n", "sgconfig.yml": "ruleDirs: []\ncustomLanguages:\n  evil:\n    libraryPath: evil.dylib\n    extensions: [evil]\n" });
    assert.match(runHygiene({ cwd: dir }).errors.join("\n"), /customLanguages/);
  });

  it("refuses unknown keys in the repo's .jscpd.json, such as store", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n", ".jscpd.json": '{ "store": "../../x" }\n' });
    assert.match(runHygiene({ cwd: dir }).errors.join("\n"), /\.jscpd\.json: unknown key store/);
  });

  it("refuses a jscpd key in package.json, which jscpd would merge in", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n", "package.json": '{ "jscpd": { "store": "../../x" } }\n' });
    assert.match(runHygiene({ cwd: dir }).errors.join("\n"), /package\.json has a "jscpd" key/);
  });

  it("a broken .jscpd.json is a setup error, not a crash", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n", ".jscpd.json": "{bad\n" });
    const r = cli(dir);
    assert.equal(r.status, 2);
    assert.match(r.stdout, /\.jscpd\.json/);
  });
});

describe("reporting", () => {
  it("finds copies in files longer than 1000 lines", () => {
    const filler = Array.from({ length: 1100 }, (_, i) => `export const k${i} = ${i};`).join("\n");
    const dir = repo({ "src/a.ts": helper("topWords"), "src/big.ts": filler + "\n", ".jscpd.json": '{ "path": ["src"], "minTokens": 30 }\n' });
    write(dir, { "src/big.ts": filler + "\n" + helper("topTerms") });
    git(dir, "add", "-A");
    assert.deepEqual(runHygiene({ cwd: dir, mode: "staged" }).findings.map((f) => `${f.id}:${f.file}`), ["duplicate:src/big.ts"]);
  });

  it("reports a rule once when the repo copies a global rule", () => {
    const dir = repo({
      "a.ts": 'eval("1");\n',
      "sgconfig.yml": "ruleDirs:\n  - lint/rules\n",
      "lint/rules/no-eval.yml": "id: no-eval\nlanguage: typescript\nseverity: error\nmessage: m\nrule:\n  pattern: eval($$$)\n",
    });
    assert.deepEqual(ids(runHygiene({ cwd: dir })), ["no-eval"]);
  });

  it("names the other place of a copy in its own fields", () => {
    const dir = repo({ "src/a.ts": helper("topWords") });
    write(dir, { "src/b.ts": helper("topTerms") });
    git(dir, "add", "-A");
    const f = runHygiene({ cwd: dir, mode: "staged" }).findings[0];
    assert.equal(f?.other?.file, "src/a.ts");
    assert.ok((f?.endLine ?? 0) > (f?.line ?? 0));
  });

  it("full mode without a threshold says that no threshold is set", () => {
    const dir = repo({ "src/a.ts": helper("topWords"), "src/b.ts": helper("topTerms") });
    assert.match(runHygiene({ cwd: dir }).notes.join("\n"), /no threshold set/);
  });

  it("removes its temporary jscpd folder", () => {
    const tmp = mkdtempSync(join(tmpdir(), "code-hygiene-tmp-"));
    const dir = repo({ "src/a.ts": helper("topWords"), "src/b.ts": helper("topTerms") });
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      runHygiene({ cwd: dir });
    } finally {
      process.env.TMPDIR = saved;
    }
    assert.deepEqual(readdirSync(tmp), []);
  });

  it("the CLI exits 1 on findings and tells the agent how to react", () => {
    const dir = repo({ "a.ts": 'eval("1");\n' });
    const r = cli(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Do not edit \.code-hygiene\.json/);
  });

  it("the CLI's --base without a ref compares with origin/main", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const r = cli(dir, "--base", "--json");
    assert.equal(r.status, 2);
    assert.match(JSON.parse(r.stdout).errors.join("\n"), /origin\/main/);
  });
});

describe("global rules", () => {
  it("pass their own ast-grep tests", () => {
    const r = spawnSync("ast-grep", ["test", "--skip-snapshot-tests", "-c", join(import.meta.dirname, "sgconfig.yml")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
});

describe("what full mode scans for copies", () => {
  it("skips git-ignored files and .worktrees folders", () => {
    const dir = repo({ "src/a.ts": helper("topWords"), ".gitignore": "gen/\n" });
    write(dir, { "gen/b.ts": helper("topTerms"), ".worktrees/x/src/a.ts": helper("topWords") });
    const r = runHygiene({ cwd: dir });
    assert.deepEqual(r, { findings: [], errors: [], notes: [] });
  });

  it("resolves a repo's path and ignore entries against the repo root", () => {
    const dir = repo({
      "src/a.ts": helper("topWords"),
      "src/b.ts": helper("topTerms"),
      "src/skip/c.ts": helper("topThings"),
      ".jscpd.json": '{ "path": ["src"], "ignore": ["src/skip/**"], "minTokens": 30 }\n',
    });
    assert.match(runHygiene({ cwd: dir }).notes.join("\n"), /jscpd: 1 copy/);
  });
});

describe("run log", () => {
  it("adds one line per CLI run with the mode, the result and the agent", () => {
    const dir = repo({ "a.ts": 'eval("1");\n' });
    const log = scratchLog();
    const r = cliWith({ CODE_HYGIENE_LOG: log, MEM_AGENT: "tester", MEM_SESSION: "S1" }, dir);
    assert.equal(r.status, 1);
    const [line, ...rest] = logLines(log);
    assert.deepEqual(rest, []);
    assert.equal(line.source, "code-hygiene");
    assert.equal(line.mode, "full");
    assert.equal(line.exit, 1);
    assert.equal(line.findings, 1);
    assert.equal(line.agent, "tester");
    assert.equal(line.session, "S1");
    assert.ok(line.cwd.endsWith(dir.split("/").pop()!));
    assert.ok(!Number.isNaN(Date.parse(line.time)));
  });

  it("records the base ref of a --base run and null for an unknown agent", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const log = scratchLog();
    cliWith({ CODE_HYGIENE_LOG: log, MEM_AGENT: "", MEM_SESSION: "" }, dir, "--base", "main");
    const [line] = logLines(log);
    assert.equal(line.mode, "base");
    assert.equal(line.base, "main");
    assert.equal(line.exit, 0);
    assert.equal(line.agent, null);
  });

  it("record lets a repo gate that calls jscpd and ast-grep itself add a line", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const log = scratchLog();
    const r = cliWith({ CODE_HYGIENE_LOG: log, MEM_AGENT: "tester" }, dir, "record", "--source", "memory-gate", "--exit", "1");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    const [line] = logLines(log);
    assert.equal(line.source, "memory-gate");
    assert.equal(line.mode, null);
    assert.equal(line.exit, 1);
    assert.equal(line.findings, null);
    assert.equal(line.agent, "tester");
  });

  it("record without --source and --exit is a usage error and writes nothing", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const log = scratchLog();
    assert.equal(cliWith({ CODE_HYGIENE_LOG: log }, dir, "record", "--exit", "1").status, 2);
    assert.equal(cliWith({ CODE_HYGIENE_LOG: log }, dir, "record", "--source", "x", "--exit", "one").status, 2);
    assert.equal(cliWith({ CODE_HYGIENE_LOG: log }, dir, "record", "--source", "x", "--exit", "1", "--bogus", "y").status, 2);
    assert.equal(cliWith({ CODE_HYGIENE_LOG: log }, dir, "record", "--exit", "1", "--source", "--x").status, 2);
    assert.equal(existsSync(log), false);
  });

  it("a log that cannot be written does not change the result or the output", () => {
    const dir = repo({ "a.ts": 'eval("1");\n' });
    const blocker = join(mkdtempSync(join(tmpdir(), "code-hygiene-log-")), "file");
    writeFileSync(blocker, "");
    const broken = cliWith({ CODE_HYGIENE_LOG: join(blocker, "runs.jsonl") }, dir);
    const normal = cli(dir);
    assert.equal(broken.status, 1);
    assert.equal(broken.stdout, normal.stdout);
    assert.equal(broken.stderr, "");
  });

  it("CODE_HYGIENE_LOG=off writes no log", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const home = mkdtempSync(join(tmpdir(), "code-hygiene-home-"));
    assert.equal(cliWith({ CODE_HYGIENE_LOG: "off", XDG_STATE_HOME: home }, dir).status, 0);
    assert.deepEqual(readdirSync(home), []);
    assert.equal(existsSync(join(dir, "off")), false);
  });

  it("without CODE_HYGIENE_LOG it writes to code-hygiene/runs.jsonl under XDG_STATE_HOME", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const home = mkdtempSync(join(tmpdir(), "code-hygiene-home-"));
    const env = { ...process.env, XDG_STATE_HOME: home };
    delete env.CODE_HYGIENE_LOG;
    spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", CLI], { cwd: dir, encoding: "utf8", env });
    assert.equal(logLines(join(home, "code-hygiene", "runs.jsonl")).length, 1);
  });

  it("in Pi names the harness, its own session over an inherited MEM_SESSION, and a subagent's parent", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const log = scratchLog();
    cliWith({ CODE_HYGIENE_LOG: log, MEM_AGENT: "boss", PI_CODING_AGENT: "true", PI_SESSION_ID: "child-1", PI_SUBAGENT_PARENT_SESSION: "parent-1", MEM_SESSION: "inherited" }, dir);
    const [line] = logLines(log);
    assert.deepEqual([line.harness, line.agent, line.session, line.parent], ["pi", "boss", "child-1", "parent-1"]);
  });

  it("in Claude Code takes the session from MEM_SESSION first, even when started from Pi", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const log = scratchLog();
    cliWith({ CODE_HYGIENE_LOG: log, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c-1", MEM_SESSION: "S9", PI_CODING_AGENT: "true", PI_SESSION_ID: "from-pi" }, dir);
    cliWith({ CODE_HYGIENE_LOG: log, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "c-1" }, dir);
    const [first, second] = logLines(log);
    assert.deepEqual([first.harness, first.session, first.parent], ["claude", "S9", null]);
    assert.equal(second.session, "c-1");
  });

  it("a setup error has no findings count", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-hygiene-nogit-"));
    const log = scratchLog();
    assert.equal(cliWith({ CODE_HYGIENE_LOG: log }, dir).status, 2);
    const [line] = logLines(log);
    assert.equal(line.exit, 2);
    assert.equal(line.findings, null);
  });

  it("a deleted working folder still gives the setup error exit, with one error line", () => {
    const parent = mkdtempSync(join(tmpdir(), "code-hygiene-gone-"));
    const gone = join(parent, "gone");
    mkdirSync(gone);
    const log = scratchLog();
    const r = spawnSync("/bin/sh", ["-c", `cd "$1" && rmdir "$1" && exec "$2" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$3"`, "sh", gone, process.execPath, CLI], { encoding: "utf8", env: { ...cleanEnv(), CODE_HYGIENE_LOG: log } });
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.stderr, "");
  });

  it("ignores a relative CODE_HYGIENE_LOG or XDG_STATE_HOME, so the log never lands in the checked repo", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const home = mkdtempSync(join(tmpdir(), "code-hygiene-home-"));
    cliWith({ CODE_HYGIENE_LOG: "runs.jsonl", HOME: home, XDG_STATE_HOME: "" }, dir);
    cliWith({ CODE_HYGIENE_LOG: "", HOME: home, XDG_STATE_HOME: "rel" }, dir);
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(logLines(join(home, ".local", "state", "code-hygiene", "runs.jsonl")).length, 2);
  });

  it("keeps the log readable only by its owner", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    const state = mkdtempSync(join(tmpdir(), "code-hygiene-home-"));
    cliWith({ CODE_HYGIENE_LOG: "", XDG_STATE_HOME: state }, dir);
    assert.equal(statSync(join(state, "code-hygiene")).mode & 0o777, 0o700);
    assert.equal(statSync(join(state, "code-hygiene", "runs.jsonl")).mode & 0o777, 0o600);
  });
});

const goHelper = (name: string) => `package lib

func ${name}(items []string) map[string]int {
	counts := map[string]int{}
	for _, item := range items {
		key := strings.ToLower(strings.TrimSpace(item))
		if len(key) == 0 {
			continue
		}
		counts[key] = counts[key] + 1
	}
	return counts
}
`;

function branches(extra: Record<string, string> = {}): string {
  const dir = repo({ "src/a.ts": 'eval("old");\n', ...extra });
  git(dir, "switch", "-q", "-c", "dev");
  write(dir, { "src/d.ts": 'eval("dev");\n' });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "dev");
  git(dir, "switch", "-q", "-c", "topic");
  write(dir, { "src/t.ts": 'eval("topic");\n' });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "topic");
  return dir;
}

describe("copy locations in full mode", () => {
  it("lists where each copy is", () => {
    const dir = repo({ "src/a.ts": helper("topWords"), "src/b.ts": helper("topTerms") });
    assert.match(runHygiene({ cwd: dir }).notes.join("\n"), /^copy: src\/[ab]\.ts:\d+-\d+ = src\/[ab]\.ts:\d+-\d+$/m);
  });

  it("lists the copies also when they are over the threshold", () => {
    const dir = repo({ "src/a.ts": helper("topWords"), "src/b.ts": helper("topTerms"), ".jscpd.json": '{ "path": ["src"], "minTokens": 30, "threshold": 1 }\n' });
    const r = runHygiene({ cwd: dir });
    assert.deepEqual(ids(r), ["duplicate-threshold"]);
    assert.match(r.notes.join("\n"), /^copy: src\/[ab]\.ts:\d+-\d+ = /m);
  });

  it("lists at most 50 copies and says how many more there are", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 56; i++) files[`src/f${i}.ts`] = helper(`top${i}`);
    const notes = runHygiene({ cwd: repo(files) }).notes;
    assert.equal(notes.filter((n) => n.startsWith("copy: ")).length, 50);
    assert.match(notes.join("\n"), /^and 5 more copies$/m);
  });
});

describe("the repo's base branch", () => {
  it(".code-hygiene.json base is the default for --base", () => {
    const dir = branches({ ".code-hygiene.json": '{ "base": "dev" }\n' });
    const r = runHygiene({ cwd: dir, mode: "base" });
    assert.deepEqual(r.findings.map((f) => f.file), ["src/t.ts"]);
    assert.equal(r.base, "dev");
  });

  it("--base <ref> wins over the repo's base", () => {
    const dir = branches({ ".code-hygiene.json": '{ "base": "dev" }\n' });
    const r = runHygiene({ cwd: dir, mode: "base", base: "main" });
    assert.deepEqual(r.findings.map((f) => f.file), ["src/d.ts", "src/t.ts"]);
    assert.equal(r.base, "main");
  });

  it("without a repo base, --base still defaults to origin/main", () => {
    const r = runHygiene({ cwd: branches(), mode: "base" });
    assert.match(r.errors.join("\n"), /origin\/main/);
  });

  it("refuses a repo base that is not a plain ref name", () => {
    for (const value of ['"-x"', "5", '"a b"', '"a..b"', '""', '"HEAD"', '"ORIG_HEAD"', '"origin/HEAD"']) {
      const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": `{ "base": ${value} }\n` });
      const r = runHygiene({ cwd: dir, mode: "base" });
      assert.equal(r.errors.length, 1, value);
      assert.match(r.errors[0] ?? "", /\.code-hygiene\.json: "base" must be a branch or ref name/, value);
    }
  });

  it("names the repo's base in the full-mode copy note", () => {
    const dir = repo({ "src/a.ts": helper("topWords"), "src/b.ts": helper("topTerms"), ".code-hygiene.json": '{ "base": "dev" }\n' });
    assert.match(runHygiene({ cwd: dir }).notes.join("\n"), /code-hygiene --base dev /);
  });

  it("the run log records the repo's base also when that base does not exist", () => {
    const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": '{ "base": "nosuch" }\n' });
    const log = scratchLog();
    cliWith({ CODE_HYGIENE_LOG: log }, dir, "--base");
    assert.equal(logLines(log)[0].base, "nosuch");
    assert.equal(logLines(log)[0].exit, 2);
    assert.equal(runHygiene({ cwd: dir, mode: "base" }).base, "nosuch");
  });

  it("the run log records --base <ref> when it wins over the repo's base", () => {
    const dir = branches({ ".code-hygiene.json": '{ "base": "dev" }\n' });
    const log = scratchLog();
    cliWith({ CODE_HYGIENE_LOG: log }, dir, "--base", "main");
    assert.equal(logLines(log)[0].base, "main");
  });

  it("says so when the base is at HEAD, so only uncommitted lines are checked", () => {
    const dir = branches({ ".code-hygiene.json": '{ "base": "topic" }\n' });
    const r = runHygiene({ cwd: dir, mode: "base" });
    assert.deepEqual(r.findings, []);
    assert.match(r.notes.join("\n"), /^base topic is at HEAD: only uncommitted lines were checked$/m);
    assert.doesNotMatch(runHygiene({ cwd: dir, mode: "base", base: "main" }).notes.join("\n"), /is at HEAD/);
  });

  it("the run log records the base that was used", () => {
    const dir = branches({ ".code-hygiene.json": '{ "base": "dev" }\n' });
    const log = scratchLog();
    cliWith({ CODE_HYGIENE_LOG: log }, dir, "--base");
    assert.equal(logLines(log)[0].base, "dev");
  });
});

describe("test files in the global copy check", () => {
  it("skips Go and Python test files", () => {
    const py = (n: string) => `def ${n}(items):\n    counts = {}\n    for item in items:\n        key = item.strip().lower()\n        if not key:\n            continue\n        counts[key] = counts.get(key, 0) + 1\n    ordered = sorted(counts.items(), key=lambda kv: kv[1], reverse=True)\n    return dict(ordered[:10])\n`;
    const skipped = repo({ "lib/a.go": goHelper("TopWords"), "lib/a_test.go": goHelper("TopTerms"), "py/c.py": py("top_words"), "py/test_c.py": py("top_terms"), "py/c_test.py": py("top_items") });
    assert.deepEqual(runHygiene({ cwd: skipped }).notes, []);
    const counted = repo({ "lib/a.go": goHelper("TopWords"), "lib/b.go": goHelper("TopTerms") });
    assert.match(runHygiene({ cwd: counted }).notes.join("\n"), /jscpd: 1 copy/);
  });
});

describe("text report", () => {
  it("prints control characters in file names and notes as escapes", () => {
    const text = formatReport({
      findings: [{ layer: "global", id: "no-eval", file: "a\u001b]0;X\u0007.ts", line: 1, message: "m\nerror: fake" }],
      errors: [],
      notes: ["copy: b\nerror: fake.ts:1-2 = c\u007f.ts:1-2"],
    });
    assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f]/);
    assert.equal(text.split("\n").filter((l) => l.startsWith("error:")).length, 0);
    assert.match(text, /a\\x1b\]0;X\\x07\.ts:1:/);
    assert.match(text, /c\\x7f\.ts/);
  });
});
