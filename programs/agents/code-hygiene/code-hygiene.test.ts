import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { addedLines, formatReport, type Report, runHygiene, rustTestRegions } from "./code-hygiene.ts";

const CLI = join(import.meta.dirname, "code-hygiene.ts");
const scratchLog = () => join(mkdtempSync(join(tmpdir(), "code-hygiene-log-")), "runs.jsonl");
const IDENTITY_ENV = ["MEM_AGENT", "MEM_SESSION", "PI_SESSION_ID", "PI_SUBAGENT_PARENT_SESSION", "PI_CODING_AGENT", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID"];
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !IDENTITY_ENV.includes(k)));
const cliWith = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", CLI, ...args], { cwd, encoding: "utf8", env: { ...cleanEnv(), CODE_HYGIENE_LOG: scratchLog(), ...env } });
const cliWithoutNetwork = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]) =>
  spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)(deny network*)", process.execPath, "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", CLI, ...args], { cwd, encoding: "utf8", env: { ...cleanEnv(), CODE_HYGIENE_LOG: scratchLog(), ...env } });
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
const checkedNotes = (r: ReturnType<typeof runHygiene>) => r.notes.filter((n) => !n.startsWith("qlty smells not checked") && !n.startsWith("files checked: "));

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
    const notes = checkedNotes(r);
    assert.equal(notes.length, 2);
    assert.match(notes[0] ?? "", /1 copy/);
    assert.match(notes[1] ?? "", /^copy: /);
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
    assert.deepEqual({ findings: r.findings, errors: r.errors, notes: checkedNotes(r) }, { findings: [], errors: [], notes: [] });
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
    assert.equal(line.allSmells, false);
    assert.equal(line.agent, "tester");
    assert.equal(line.session, "S1");
    assert.ok(line.cwd.endsWith(dir.split("/").pop()!));
    assert.ok(!Number.isNaN(Date.parse(line.time)));
    cliWith({ CODE_HYGIENE_LOG: log }, dir, "--all-smells");
    assert.equal(logLines(log)[1].allSmells, true);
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

  it("full mode lists the 10 largest copies first, says how many more, and gives all of them in details", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 15; i++) files[`src/f${i}.ts`] = helper(`top${i}`);
    files["src/zbig1.ts"] = `${helper("bigOne")}\n${helper("bigTwo")}`;
    files["src/zbig2.ts"] = `${helper("bigUno")}\n${helper("bigDos")}`;
    const r = runHygiene({ cwd: repo(files) });
    const copies = r.notes.filter((n) => n.startsWith("copy: "));
    assert.equal(copies.length, 10);
    assert.match(copies[0]!, /zbig/);
    assert.equal(r.copies, r.details!.copies.length);
    assert.match(r.notes.join("\n"), new RegExp(`^and ${r.copies! - 10} more copies; --json lists all$`, "m"));
    assert.deepEqual(Object.keys(r.details!.copies[0]!).sort(), ["end", "file", "other", "start"]);
  });

  it("a threshold failure says how many more copies, without a second command to run", () => {
    const files: Record<string, string> = { ".jscpd.json": '{ "ignore": ["**/.git/**"], "threshold": 1 }\n' };
    for (let i = 0; i < 12; i++) files[`src/f${i}.ts`] = helper(`top${i}`);
    const r = runHygiene({ cwd: repo(files) });
    assert.deepEqual(ids(r), ["duplicate-threshold"]);
    assert.equal(r.copies, 11);
    assert.match(r.notes.join("\n"), /^and 1 more copy$/m);
    assert.doesNotMatch(r.notes.join("\n"), /--json/);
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
    assert.deepEqual(checkedNotes(runHygiene({ cwd: skipped })), []);
    const counted = repo({ "lib/a.go": goHelper("TopWords"), "lib/b.go": goHelper("TopTerms") });
    assert.match(runHygiene({ cwd: counted }).notes.join("\n"), /jscpd: 1 copy/);
  });
});

describe("folders a repo tells code-hygiene to skip", () => {
  const skipEvidence = '{ "ignore": ["agents/*/evidence"] }\n';

  it("--base skips rule hits in an ignored folder, also in dot folders and untracked files", () => {
    const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": skipEvidence });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "agents/x/evidence/run.mjs": 'eval("1");\n', "agents/x/evidence/.raw/run.ts": 'eval("1");\n', "src/b.ts": 'eval("1");\n' });
    git(dir, "add", "agents/x/evidence/run.mjs", "src/b.ts");
    git(dir, "commit", "-q", "-m", "topic");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main" });
    assert.deepEqual(r.findings.map((f) => f.file), ["src/b.ts"]);
  });

  it("full mode skips rule hits and copies in an ignored folder", () => {
    const dir = repo({
      "agents/x/evidence/run.ts": 'eval("1");\n',
      "agents/x/evidence/.raw/run.ts": 'eval("1");\n',
      "agents/x/evidence/a.ts": helper("topWords"),
      "agents/x/evidence/b.ts": helper("topTerms"),
      "src/b.ts": 'eval("1");\n',
      ".code-hygiene.json": skipEvidence,
    });
    const r = runHygiene({ cwd: dir });
    assert.deepEqual(r.findings.map((f) => f.file), ["src/b.ts"]);
    assert.doesNotMatch(r.notes.join("\n"), /^copy: |^jscpd: |evidence/m);
  });

  it("matches a folder entry with or without a trailing /** and a single file, in every mode", () => {
    for (const entry of ["agents/*/evidence/**", "agents/*/evidence/", "agents/x/evidence/.raw/run.ts"]) {
      const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": JSON.stringify({ ignore: [entry] }) });
      git(dir, "switch", "-q", "-c", "topic");
      write(dir, { "agents/x/evidence/.raw/run.ts": 'eval("1");\n' });
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "topic");
      for (const mode of ["full", "base"] as const) {
        const r = runHygiene({ cwd: dir, mode, base: "main" });
        assert.deepEqual([r.errors, r.findings], [[], []], `${entry} ${mode}`);
      }
    }
  });

  it("anchors entries at the repo root in every mode, also entries without a slash", () => {
    const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": '{ "ignore": ["gen", "*.gen.ts"] }\n' });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "gen/a.ts": 'eval("1");\n', "x.gen.ts": 'eval("1");\n', "src/gen/b.ts": 'eval("1");\n', "src/y.gen.ts": 'eval("1");\n' });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    for (const mode of ["full", "base"] as const) {
      assert.deepEqual(runHygiene({ cwd: dir, mode, base: "main" }).findings.map((f) => f.file), ["src/gen/b.ts", "src/y.gen.ts"], mode);
    }
  });

  it("lets * match dot folders in --base", () => {
    const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": skipEvidence });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "agents/.x/evidence/z.ts": 'eval("1");\n' });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    assert.deepEqual(runHygiene({ cwd: dir, mode: "base", base: "main" }).findings, []);
  });

  it("does not hand ignored files to ast-grep at all, so a big ignored folder costs no time", () => {
    const realSg = execFileSync("sh", ["-c", "command -v ast-grep"], { encoding: "utf8" }).trim();
    const bin = mkdtempSync(join(tmpdir(), "code-hygiene-sg-"));
    writeFileSync(join(bin, "ast-grep"), `#!/bin/sh\necho "$*" >> ${bin}/calls\nexec ${realSg} "$@"\n`);
    chmodSync(join(bin, "ast-grep"), 0o755);
    const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": skipEvidence });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "agents/x/evidence/run.ts": 'eval("1");\n', "src/b.ts": "export const b = 1;\n" });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    runHygiene({ cwd: dir, mode: "base", base: "main", env });
    runHygiene({ cwd: dir, env });
    const calls = readFileSync(join(bin, "calls"), "utf8").split("\n").filter((l) => l.startsWith("scan"));
    assert.ok(calls.some((l) => l.endsWith("-- src/b.ts")), calls.join("\n"));
    assert.ok(!calls.some((l) => l.includes("agents/x/evidence/run.ts")), calls.join("\n"));
    assert.ok(calls.some((l) => l.includes("--globs !/agents/*/evidence -- .")), calls.join("\n"));
  });

  it("does not give qlty files in an ignored folder", () => {
    const out = mkdtempSync(join(tmpdir(), "code-hygiene-probe-"));
    const qlty = fakeQlty(`find . -type f -not -path './.git/*' -not -path './.qlty/*' | sort > ${out}/files`);
    runHygiene({ cwd: repo({ "src/a.ts": helper("topWords"), "agents/x/evidence/b.ts": helper("topTerms"), ".code-hygiene.json": skipEvidence }), env: { ...process.env, CODE_HYGIENE_QLTY: qlty } });
    assert.deepEqual(readFileSync(join(out, "files"), "utf8").trim().split("\n"), ["./src/a.ts"]);
  });

  it("refuses entries that are not plain relative paths or globs", () => {
    for (const ignore of ["agents", [1], ["!src"], ["/etc"], ["../x"], ["a/../b"], ["a,b"], [""], ["."], ["./src"], ["-x"], ["*"], ["**"], ["*/**"], [" src"], ["src/!(keep)"]]) {
      const dir = repo({ "src/a.ts": "export const a = 1;\n", ".code-hygiene.json": JSON.stringify({ ignore }) });
      assert.match(runHygiene({ cwd: dir }).errors.join("\n"), /\.code-hygiene\.json: "ignore" must be a list of relative paths or globs/, JSON.stringify(ignore));
    }
  });
});

describe("languages in the global copy check", () => {
  const rs = (name: string) => `pub fn ${name}(items: &[String]) -> std::collections::HashMap<String, usize> {
    let mut counts = std::collections::HashMap::new();
    for item in items {
        let key = item.trim().to_lowercase();
        if key.is_empty() {
            continue;
        }
        *counts.entry(key).or_insert(0) += 1;
    }
    counts
}
`;
  const inTests = (body: string) => `pub fn lib() -> u8 {
    1
}

#[cfg(test)]
mod tests {
    use super::*;

${body.replace(/^/gm, "    ")}
}
`;
  const copyFiles = (r: ReturnType<typeof runHygiene>) => r.notes.filter((n) => n.startsWith("copy: ")).map((n) => n.replace(/:\d+-\d+/g, ""));

  it("finds copies in TSX, JSX, Rust, Java, Kotlin and Elixir, not in Terraform", () => {
    const ts = helper("topWords");
    const java = `class A {\n${ts.replace(/export function (\w+)\(items: string\[\]\): Record<string, number>/, "static java.util.Map<String, Integer> $1(String[] items)")}}\n`;
    const ex = (m: string) => `defmodule ${m} do\n  def top_words(items) do\n    items\n    |> Enum.map(&String.trim/1)\n    |> Enum.map(&String.downcase/1)\n    |> Enum.reject(&(&1 == ""))\n    |> Enum.frequencies()\n    |> Enum.sort_by(fn {_k, v} -> -v end)\n    |> Enum.take(10)\n    |> Enum.map(fn {k, v} -> %{word: k, count: v, share: v / length(items)} end)\n  end\nend\n`;
    const tf = (n: string) => `resource "aws_s3_bucket" "${n}" {\n  bucket = "example-${n}"\n  tags = {\n    team = "platform"\n    env = "prod"\n    owner = "ops"\n    cost = "shared"\n  }\n  lifecycle {\n    prevent_destroy = true\n  }\n}\n`;
    const dir = repo({
      "ui/a.tsx": ts, "ui/b.tsx": helper("topTerms"),
      "ui/c.jsx": ts.replace(/: [^,){]+/g, ""), "ui/d.jsx": helper("topThings").replace(/: [^,){]+/g, ""),
      "rs/a.rs": rs("top_words"), "rs/b.rs": rs("top_terms"),
      "java/A.java": java, "java/B.java": java.replace("class A", "class B"),
      "kt/a.kt": ts.replace("export function", "fun"), "kt/b.kt": helper("topTerms").replace("export function", "fun"),
      "ex/a.ex": ex("A"), "ex/b.ex": ex("B"),
      "tf/a.tf": tf("a"), "tf/b.tf": tf("b"),
    });
    const files = copyFiles(runHygiene({ cwd: dir })).join("\n");
    for (const f of ["ui/a.tsx", "ui/c.jsx", "rs/a.rs", "java/A.java", "kt/a.kt", "ex/a.ex"]) assert.match(files, new RegExp(f.replace(".", "\\.")), f);
    assert.doesNotMatch(files, /\.tf/);
  });

  it("treats Rust #[cfg(test)] modules as tests: no copy notes for them in full mode", () => {
    const dir = repo({ "src/a.rs": inTests(rs("top_words")), "src/b.rs": inTests(rs("top_terms")) });
    const r = runHygiene({ cwd: dir });
    assert.deepEqual(copyFiles(r), []);
    assert.doesNotMatch(r.notes.join("\n"), /^jscpd: /m);
  });

  it("never lets a Rust test item swallow the normal code after it", () => {
    const heads: Record<string, string> = {
      oneLineMod: "#[cfg(test)] mod tests;\n",
      oneLineUse: "#[cfg(test)] use std::fmt;\n",
      charBrace: "#[cfg(test)]\nmod tests {\n    fn t() { assert_eq!('{', '{'); }\n}\n",
      strBrace: '#[cfg(test)]\nmod tests {\n    fn t() { let _s = "{"; }\n}\n',
      rawStrBrace: '#[cfg(test)]\nmod tests {\n    fn t() { let _s = r#"{"#; }\n}\n',
      commentBrace: "#[cfg(test)]\nmod tests {\n    fn t() {}\n    // {\n}\n",
      unclosed: "#[cfg(test)]\nmod tests {\n    fn t() {\n",
    };
    for (const [name, head] of Object.entries(heads)) {
      const dir = repo({ "src/a.rs": rs("top_words") });
      git(dir, "switch", "-q", "-c", "topic");
      write(dir, { "src/n.rs": `${head}\n${rs("top_terms")}` });
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "topic");
      const r = runHygiene({ cwd: dir, mode: "base", base: "main" });
      assert.deepEqual(r.findings.filter((f) => f.id === "duplicate").map((f) => f.file), ["src/n.rs"], name);
    }
  });

  it("still reports a copy that starts in a test module and runs into normal code", () => {
    const longest = `pub fn longest(items: &[String]) -> Option<String> {
    let mut best: Option<String> = None;
    for item in items {
        let word = item.trim();
        match &best {
            Some(b) if b.len() >= word.len() => {}
            _ => best = Some(word.to_string()),
        }
    }
    best
}
`;
    const span = (head: string) => `${head} {\n${rs("first_part")}}\n\n${longest}`;
    const dir = repo({ "src/a.rs": span("mod helpers") });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/n.rs": span("#[cfg(test)]\nmod tests") });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main" });
    assert.deepEqual(r.findings.filter((f) => f.id === "duplicate").map((f) => f.file), ["src/n.rs"]);
  });

  it("treats a one-line #[cfg(test)] mod tests { as a test module", () => {
    const oneLine = (body: string) => `pub fn lib() -> u8 {\n    1\n}\n\n#[cfg(test)] mod tests {\n    use super::*;\n\n${body.replace(/^/gm, "    ")}\n}\n`;
    assert.deepEqual(copyFiles(runHygiene({ cwd: repo({ "src/a.rs": oneLine(rs("top_words")), "src/b.rs": oneLine(rs("top_terms")) }) })), []);
  });

  it("ignores braces in strings, chars, raw strings and comments inside a test module", () => {
    for (const line of ['let _s = "}";', "let _c = '}';", 'let _r = r#"}"#;', 'let _q = r#"say "}" now"#;', "// }", 'let _e = "\\"}";']) {
      const lines = ["#[cfg(test)]", "mod tests {", "    fn t() {", `        ${line}`, "    }", "}", "pub fn real() {}"];
      assert.deepEqual(rustTestRegions(lines), [[1, 6]], line);
    }
  });

  it("follows strings and comments that span lines inside a test module", () => {
    const cases: Record<string, string[]> = {
      multiLineString: ['let _b = b"{\\"error\\":{\\"code\\":403, \\', '    more\\"}}"', '    .to_vec();'],
      multiLineRaw: ['let _r = r#"{', '  "a": "}"', '"#;'],
      blockComment: ["/* {", "   { */"],
      nestedBlockComment: ["/* outer /* inner { */ still comment { */"],
      lifetimes: ["fn f<'a>(x: &'a str) -> &'static str { x; \"\" }"],
      quoteChar: ["let _q = '\"'; let _b = '{';"],
      escapedChars: ["let _e = '\\''; let _u = '\\u{7B}'; let _n = '\\n';"],
      wideChar: ["let _w = '\u{1F600}'; let _x = '{';", "let _t = ('\u{1F600}','{');"],
      byteRawString: ['let _y = br#"}"#;'],
    };
    for (const [name, body] of Object.entries(cases)) {
      const lines = ["#[cfg(test)]", "mod tests {", "    fn t() {", ...body.map((l) => `        ${l}`), "    }", "}", "pub fn real() {}"];
      assert.deepEqual(rustTestRegions(lines), [[1, lines.length - 1]], name);
    }
  });

  it("counts items whose cfg holds only in tests, and test features, as test code", () => {
    const region = (attr: string) => rustTestRegions([attr, "mod tests {", "    fn t() {}", "}", "pub fn real() {}"]);
    for (const attr of ["#[cfg(test)]", '#[cfg(any(test, feature = "testing"))]', '#[cfg(any(feature = "a", test, feature = "b"))]', "#[cfg(all(test, unix))]", "#[cfg(all(unix, any(test, feature = \"x\")))]", "  #[cfg( any( test , feature = \"testing\" ) )]", "#[cfg(test)] #[allow(dead_code)]", '#[cfg(any(test, feature = "testing",))]', "#[cfg (test)]", '#[cfg(any (test, feature = "x"))]', "#[cfg(all(test,))]"]) {
      assert.deepEqual(region(attr), [[1, 4]], attr);
    }
    for (const attr of ["#[cfg(not(test))]", "#[cfg(any(unix, test))]", "#[cfg(any(not(test), feature = \"x\"))]", '#[cfg(feature = "test")]', "#[cfg(all(not(test), unix))]", "#[cfg(any(unix, all(test, x)))]", "#[cfg(testing)]", "#[cfg(test", '#[cfg(any(feature = "x"))]']) {
      assert.deepEqual(region(attr), [], attr);
    }
  });

  it("scans a file full of #[cfg(test)] lines in linear time", () => {
    const lines = [...Array(30000).fill("#[cfg(test)]"), ...rs("top_words").split("\n")];
    const start = Date.now();
    assert.deepEqual(rustTestRegions(lines), [[1, 30011]]);
    assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms`);
  });

  it("a threshold failure lists the copies it counted, also those between Rust tests", () => {
    const dir = repo({ "src/a.rs": inTests(rs("top_words")), "src/b.rs": inTests(rs("top_terms")), ".jscpd.json": '{ "formatsExts": { "rust": ["rs"] }, "ignore": ["**/.git/**"], "threshold": 1 }\n' });
    const r = runHygiene({ cwd: dir });
    assert.match(r.findings.map((f) => f.message).join("\n"), /^1 copies \(1 between Rust test modules\), /m);
    assert.equal(copyFiles(r).length, 1);
  });

  it("applies the Rust test rule only to .rs files", () => {
    const withMarker = (name: string) => `export const doc = \`\n#[cfg(test)]\n\`\n${helper(name)}`;
    const dir = repo({ "src/a.ts": withMarker("topWords"), "src/b.ts": withMarker("topTerms") });
    assert.equal(copyFiles(runHygiene({ cwd: dir })).length, 1);
  });

  it("does not note smells inside a Rust test module", process.env.CODE_HYGIENE_QLTY ? {} : { skip: "CODE_HYGIENE_QLTY is not set" }, () => {
    const deepRs = (name: string) => `pub fn ${name}(a: i32, b: i32, e: &[i32]) -> i32 {
    let mut out = 0;
    for x in e {
        if *x > a {
            if (b > 2 && a < 9) || (*x % 2 == 0 && b < 0) || (a < 0 && b < 0) {
                for i in 0..b {
                    if i % 3 == 0 {
                        while out < 10 {
                            if out % 2 == 0 { out += 1; } else if out % 3 == 0 { out += 2; } else { out += 3; }
                        }
                    } else if i % 5 == 0 { out -= 1; } else { out += i; }
                }
            } else if *x < 0 { out -= *x; } else { out += 1; }
        } else { out -= 1; }
    }
    out
}
`;
    const r = runHygiene({ cwd: repo({ "src/a.rs": `${inTests(deepRs("route_t"))}\n${deepRs("route")}` }), env: withQlty() });
    const lines = smells(r);
    assert.ok(lines.some((n) => /\[function-complexity\].*: route$/.test(n)), lines.join("\n"));
    assert.ok(!lines.some((n) => /route_t$/.test(n)), lines.join("\n"));
  });

  it("--base does not report a copy added inside a Rust test module, but does outside it", () => {
    const dir = repo({ "src/a.rs": rs("top_words") });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/t.rs": inTests(rs("top_terms")), "src/n.rs": `${inTests("fn helper() {}\n")}\n${rs("top_things")}` });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main" });
    assert.deepEqual(r.findings.filter((f) => f.id === "duplicate").map((f) => f.file), ["src/n.rs"]);
  });
});

const DEADCODE = process.env.CODE_HYGIENE_DEADCODE;
const needsDeadcode = DEADCODE ? {} : { skip: "CODE_HYGIENE_DEADCODE is not set (the wrapper sets it to the Nix gotools deadcode)" };
const withDeadcode = (env: NodeJS.ProcessEnv = {}) => ({ ...process.env, CODE_HYGIENE_DEADCODE: DEADCODE, ...env });
const goModule = (extra: Record<string, string> = {}) => ({
  "go.mod": "module example.com/probe\n\ngo 1.22\n",
  "cmd/app/main.go": 'package main\n\nimport "example.com/probe/lib"\n\nfunc main() { lib.Used() }\n\nfunc deadMain() {}\n',
  "lib/lib.go": "package lib\n\ntype T struct{}\n\nfunc Used() { helper() }\n\nfunc helper() {}\n\nfunc deadHelper() {}\n\nfunc Exported() {}\n\nfunc (T) deadMethod() {}\n\nfunc onlyTest() int { return 1 }\n",
  "lib/lib_test.go": 'package lib\n\nimport "testing"\n\nfunc TestOnly(t *testing.T) { _ = onlyTest() }\n',
  ...extra,
});
const deadNotes = (r: ReturnType<typeof runHygiene>) => r.notes.filter((n) => n.startsWith("dead: "));

describe("Go dead code", () => {
  it("notes unreachable unexported functions, not exported library functions or ones only tests call", needsDeadcode, () => {
    const r = runHygiene({ cwd: repo(goModule()), env: withDeadcode() });
    assert.deepEqual(r.findings, []);
    assert.deepEqual(deadNotes(r), ["dead: cmd/app/main.go:7 deadMain", "dead: lib/lib.go:9 deadHelper", "dead: lib/lib.go:13 T.deadMethod"]);
    assert.ok(r.notes.includes("deadcode: 3 unreachable functions in 2 files (information: delete one only if your change made it dead or the user asks)"), r.notes.join("\n"));
    assert.equal(r.dead, 3);
    assert.deepEqual(r.details!.dead[0], { file: "cmd/app/main.go", line: 7, name: "deadMain" });
    assert.deepEqual(r.coverage!.checked.deadcode, ["cmd/app/main.go", "lib/lib.go"]);
    assert.deepEqual(r.coverage!.skipped.deadcode, ["lib/lib_test.go"]);
  });

  it("runs deadcode without its own sandbox only when the shell is already sandboxed with no network", () => {
    const json = `echo '[{"Name":"main","Funcs":[{"Name":"deadMain","Position":{"File":"cmd/app/main.go","Line":7},"Generated":false}]}]'`;
    const offline = sandboxedOnce("deadcode", json);
    const report = JSON.parse(cliWithoutNetwork({ CODE_HYGIENE_DEADCODE: offline.bin, PATH: process.env.PATH }, repo(goModule()), "--json").stdout) as ReturnType<typeof runHygiene>;
    assert.deepEqual(deadNotes(report), ["dead: cmd/app/main.go:7 deadMain"]);
    assert.deepEqual(offline.calls(), ["refused", "ran"]);
    const online = sandboxedOnce("deadcode", json);
    const r = runHygiene({ cwd: repo(goModule()), env: { ...process.env, CODE_HYGIENE_DEADCODE: online.bin } });
    assert.ok(r.notes.includes("deadcode not checked in the repo root: this shell is already sandboxed and its network is not shown to be blocked, so deadcode's no-network sandbox cannot start. Not a failure; nothing to do."), r.notes.join("\n"));
    assert.deepEqual(online.calls(), ["refused"]);
  });

  it("never fails the check, and reports the count in the verdict, --json and the run log", needsDeadcode, () => {
    const dir = repo(goModule());
    const log = scratchLog();
    const env = { CODE_HYGIENE_DEADCODE: DEADCODE, CODE_HYGIENE_LOG: log };
    const text = cliWith(env, dir);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout.trim().split("\n").at(-1)!, /^code-hygiene: pass \(0 findings; notes: .*3 dead functions\)$/);
    assert.equal(logLines(log)[0].dead, 3);
    const json = JSON.parse(cliWith(env, dir, "--json").stdout);
    assert.equal(json.dead, 3);
    assert.equal(json.details.dead.length, 3);
  });

  it("--base notes dead functions only in Go files the change added lines to, and skips the check when no Go file changed", needsDeadcode, () => {
    const dir = repo({ ...goModule(), "web/a.ts": "export const a = 1;\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "lib/lib.go": `${goModule()["lib/lib.go"]}\nfunc newDead() {}\n` });
    git(dir, "commit", "-qam", "dead");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main", env: withDeadcode() });
    assert.deepEqual(deadNotes(r), ["dead: lib/lib.go:9 deadHelper", "dead: lib/lib.go:13 T.deadMethod", "dead: lib/lib.go:17 newDead"]);
    assert.ok(r.notes.includes("deadcode: 3 unreachable functions in 1 file you changed (delete those your change made dead, or call them if they should run)"), r.notes.join("\n"));
    git(dir, "switch", "-q", "-c", "web", "main");
    write(dir, { "web/a.ts": "export const a = 2;\n" });
    git(dir, "commit", "-qam", "web");
    const web = runHygiene({ cwd: dir, mode: "base", base: "main", env: withDeadcode() });
    assert.equal(web.dead, undefined);
    assert.ok(!web.notes.some((n) => n.startsWith("dead")), web.notes.join("\n"));
  });

  it("--base lists up to 50 dead functions, full mode the first 10", needsDeadcode, () => {
    const many = [...Array(12).keys()].map((k) => `func dead${k}() {}\n`).join("\n");
    const dir = repo({ "go.mod": "module example.com/probe\n\ngo 1.22\n", "main.go": "package main\n\nfunc main() {}\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "main.go": `package main\n\nfunc main() {}\n\n${many}` });
    git(dir, "commit", "-qam", "many");
    assert.equal(deadNotes(runHygiene({ cwd: dir, mode: "base", base: "main", env: withDeadcode() })).length, 12);
    const full = runHygiene({ cwd: dir, env: withDeadcode() });
    assert.equal(deadNotes(full).length, 10);
    assert.ok(full.notes.includes("and 2 more dead functions; --json lists all"), full.notes.join("\n"));
  });

  it("without CODE_HYGIENE_DEADCODE, says it was not checked in a Go repo, and nothing in a repo without Go", () => {
    const env = { ...process.env };
    delete env.CODE_HYGIENE_DEADCODE;
    const go = runHygiene({ cwd: repo(goModule()), env });
    assert.ok(go.notes.includes("deadcode not checked: CODE_HYGIENE_DEADCODE is not set to an absolute path (the code-hygiene wrapper sets it)"), go.notes.join("\n"));
    const relative = runHygiene({ cwd: repo(goModule()), env: { ...env, CODE_HYGIENE_DEADCODE: "deadcode" } });
    assert.ok(relative.notes.some((n) => n.startsWith("deadcode not checked: CODE_HYGIENE_DEADCODE is not set to an absolute path")), relative.notes.join("\n"));
    const ts = runHygiene({ cwd: repo({ "src/a.ts": "export const a = 1;\n" }), env });
    assert.ok(!ts.notes.some((n) => n.startsWith("deadcode")), ts.notes.join("\n"));
  });

  it("a module whose dependencies are missing is a note, and nothing is written into the repo", needsDeadcode, () => {
    const dir = repo({ "go.mod": "module example.com/probe\n\ngo 1.22\n\nrequire github.com/nonexistent/zzz v1.2.3\n", "main.go": 'package main\n\nimport _ "github.com/nonexistent/zzz"\n\nfunc main() {}\n\nfunc dead() {}\n' });
    const r = runHygiene({ cwd: dir, env: withDeadcode() });
    assert.ok(r.notes.some((n) => n.startsWith("deadcode not checked in the repo root: deadcode exited 1: ") && n.includes("missing go.sum entry")), r.notes.join("\n"));
    assert.equal(r.dead, undefined);
    assert.equal(git(dir, "status", "--porcelain"), "");
  });

  it("says a module with no main package or test has nothing to start from", needsDeadcode, () => {
    const r = runHygiene({ cwd: repo({ "go.mod": "module example.com/probe\n\ngo 1.22\n", "lib.go": "package probe\n\nfunc lonely() {}\n\nfunc Other() { lonely() }\n" }), env: withDeadcode() });
    assert.ok(r.notes.includes("deadcode not checked in the repo root: no main package or test to start from"), r.notes.join("\n"));
  });

  it(".code-hygiene.json can switch deadcode off", needsDeadcode, () => {
    const r = runHygiene({ cwd: repo({ ...goModule(), ".code-hygiene.json": '{ "disable": ["deadcode"] }\n' }), env: withDeadcode() });
    assert.equal(r.dead, undefined);
    assert.deepEqual(deadNotes(r), []);
  });

  it("skips dead helpers in test files", needsDeadcode, () => {
    const files = goModule({ "lib/lib_test.go": 'package lib\n\nimport "testing"\n\nfunc TestOnly(t *testing.T) { _ = onlyTest() }\n\nfunc deadTestHelper() {}\n' });
    assert.ok(!deadNotes(runHygiene({ cwd: repo(files), env: withDeadcode() })).some((n) => n.includes("deadTestHelper")));
  });

  it("says nothing for Go files outside any module", () => {
    const r = runHygiene({ cwd: repo({ "src/a.ts": "export const a = 1;\n", "testdata/x.go": "package x\n\nfunc f() {}\n", "tools/y.go": "package main\n\nfunc main() {}\n\nfunc g() {}\n" }), env: withDeadcode() });
    assert.ok(!r.notes.some((n) => n.startsWith("deadcode")), r.notes.join("\n"));
  });

  it("skips folders the repo tells it to skip", needsDeadcode, () => {
    const files = goModule({ ".code-hygiene.json": '{ "ignore": ["lib"] }\n' });
    assert.deepEqual(deadNotes(runHygiene({ cwd: repo(files), env: withDeadcode() })), ["dead: cmd/app/main.go:7 deadMain"]);
  });

  it("notes exported functions in a main package, which nothing else can import", needsDeadcode, () => {
    const files = { "go.mod": "module example.com/probe\n\ngo 1.22\n", "main.go": "package main\n\nfunc main() {}\n\nfunc Helper() {}\n" };
    assert.deepEqual(deadNotes(runHygiene({ cwd: repo(files), env: withDeadcode() })), ["dead: main.go:5 Helper"]);
  });

  it("notes unexported names that start with a non-ASCII letter", needsDeadcode, () => {
    const files = { "go.mod": "module example.com/probe\n\ngo 1.22\n", "lib/lib.go": "package lib\n\nfunc Used() {}\n\nfunc \u00e9psilon() {}\n", "main.go": 'package main\n\nimport "example.com/probe/lib"\n\nfunc main() { lib.Used() }\n' };
    assert.deepEqual(deadNotes(runHygiene({ cwd: repo(files), env: withDeadcode() })), ["dead: lib/lib.go:5 \u00e9psilon"]);
  });

  it("does not check modules under testdata or vendor", needsDeadcode, () => {
    const files = goModule({ "testdata/fix/go.mod": "module example.com/fix\n\ngo 1.22\n", "testdata/fix/main.go": "package main\n\nfunc main() {}\n\nfunc fixtureDead() {}\n" });
    const r = runHygiene({ cwd: repo(files), env: withDeadcode() });
    assert.ok(!r.notes.some((n) => n.includes("fixtureDead") || n.includes("testdata")), r.notes.join("\n"));
  });

  it("gives each nested module its own run", needsDeadcode, () => {
    const mod = (name: string, fn: string) => ({ [`${name}go.mod`]: `module example.com/m${fn}\n\ngo 1.22\n`, [`${name}main.go`]: `package main\n\nfunc main() {}\n\nfunc ${fn}() {}\n` });
    const files = { ...mod("", "rootDead"), ...mod("sub/", "subDead"), ...mod("x/", "xDead") };
    assert.deepEqual(deadNotes(runHygiene({ cwd: repo(files), env: withDeadcode() })), ["dead: main.go:5 rootDead", "dead: sub/main.go:5 subDead", "dead: x/main.go:5 xDead"]);
  });

  it("runs deadcode with no network, a clean environment, offline Go settings and its arguments", async () => {
    const server = createServer((c) => c.end());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    try {
      const out = mkdtempSync(join(tmpdir(), "code-hygiene-probe-"));
      const fake = join(mkdtempSync(join(tmpdir(), "code-hygiene-fake-deadcode-")), "deadcode");
      writeFileSync(fake, `#!/bin/sh\n/usr/bin/nc -z -w 2 127.0.0.1 ${port}; echo "nc=$?" > ${out}/probe\necho "args=$*" >> ${out}/probe\nenv >> ${out}/probe\necho null\n`);
      chmodSync(fake, 0o755);
      cliWith({ CODE_HYGIENE_DEADCODE: fake, GITHUB_TOKEN: "t0ken", GOFLAGS: "-mod=mod", GOPROXY: "https://proxy.golang.org" }, repo(goModule()));
      const probe = readFileSync(join(out, "probe"), "utf8");
      assert.match(probe, /^nc=[1-9]/m);
      assert.match(probe, /^args=-test -json \.\/\.\.\.$/m);
      for (const line of ["GOPROXY=off", "GOENV=off", "GOTOOLCHAIN=local", "GOFLAGS="]) assert.ok(probe.split("\n").includes(line), `${line}\n${probe}`);
      assert.doesNotMatch(probe, /t0ken/);
    } finally {
      server.close();
    }
  });
});

describe("coverage", () => {
  const fakeShellcheck = () => {
    const bin = join(mkdtempSync(join(tmpdir(), "code-hygiene-cov-sc-")), "shellcheck");
    writeFileSync(bin, `#!/bin/sh\necho '{"comments":[]}'\n`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const lines = (prefix: string) => Array.from({ length: 6 }, (_, i) => `${prefix}${i}`).join("\n") + "\n";
  const branch = () => {
    const dir = repo({ "keep.txt": "x\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, {
      "src/a.js": lines("export const a"),
      "run.sh": `#!/bin/sh\n${lines("echo ")}`,
      "src/a.test.ts": lines("export const t"),
      "src/b.test.ts": lines("export const u"),
      "README.md": "# r\n",
      "docs/x.md": "# x\n",
    });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    return dir;
  };
  const env = () => ({ ...cleanEnv(), CODE_HYGIENE_SHELLCHECK: fakeShellcheck(), CODE_HYGIENE_QLTY: fakeQlty(""), CODE_HYGIENE_DEADCODE: "" });

  it("--base says how many changed files each check read, what it skipped by design, and names the files no check read", () => {
    const r = runHygiene({ cwd: branch(), mode: "base", base: "main", env: env() });
    assert.equal(r.notes.at(-1), "files checked: rules 3, comments 4, copies 2 (2 skipped by design), smells 1 (2 skipped by design), shellcheck 1; read by no check: README.md, docs/x.md");
    assert.deepEqual(r.coverage, {
      checked: { rules: ["src/a.js", "src/a.test.ts", "src/b.test.ts"], comments: ["run.sh", "src/a.js", "src/a.test.ts", "src/b.test.ts"], copies: ["run.sh", "src/a.js"], smells: ["src/a.js"], shellcheck: ["run.sh"] },
      skipped: { copies: ["src/a.test.ts", "src/b.test.ts"], smells: ["src/a.test.ts", "src/b.test.ts"] },
      unchecked: ["README.md", "docs/x.md"],
    });
  });

  it("full mode gives counts over the whole repo, without names", () => {
    const r = runHygiene({ cwd: branch(), env: env() });
    assert.equal(r.notes.at(-1), "files checked: rules 3, copies 2 (2 skipped by design), smells 1 (2 skipped by design), shellcheck 1; read by no check: 3 files");
    assert.deepEqual(r.coverage!.unchecked, ["README.md", "docs/x.md", "keep.txt"]);
  });

  it("leaves out the unread part when every file was read, and the whole line when nothing changed", () => {
    const dir = repo({ "keep.txt": "x\n" });
    assert.ok(!runHygiene({ cwd: dir, mode: "base", base: "main", env: env() }).notes.some((n) => n.startsWith("files checked")));
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/a.js": lines("export const a") });
    assert.equal(runHygiene({ cwd: dir, mode: "base", base: "main", env: env() }).notes.at(-1), "files checked: rules 1, comments 1, copies 1, smells 1");
  });

  it("names at most 10 unread files; a switched-off or missing check reads nothing", () => {
    const dir = repo({ "keep.txt": "x\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`d/${String(i).padStart(2, "0")}.md`, "# m\n"])), "run.sh": "#!/bin/sh\necho hi\n", ".code-hygiene.json": '{ "disable": ["no-new-comments", "duplicates"] }\n' });
    const r = runHygiene({ cwd: dir, mode: "base", base: "main", env: { ...env(), CODE_HYGIENE_SHELLCHECK: "" } });
    assert.equal(r.notes.at(-1), "files checked: none; read by no check: .code-hygiene.json, d/00.md, d/01.md, d/02.md, d/03.md, d/04.md, d/05.md, d/06.md, d/07.md, d/08.md and 4 more");
  });
});

describe("text report", () => {
  it("ends with one verdict line that says pass, FAIL or not checked, with the note counts", () => {
    const last = (r: Parameters<typeof formatReport>[0]) => formatReport(r).split("\n").at(-1);
    assert.equal(last({ findings: [], errors: [], notes: [] }), "code-hygiene: pass (0 findings)");
    assert.equal(last({ findings: [], errors: [], notes: ["x"], copies: 27, smells: 445 }), "code-hygiene: pass (0 findings; notes: 27 copies, 445 smells)");
    const finding = { layer: "global" as const, id: "no-eval", file: "a.ts", line: 1, message: "m" };
    assert.equal(last({ findings: [finding, finding], errors: [], notes: [], smells: 0 }), "code-hygiene: FAIL (2 findings: 2 no-eval)");
    assert.equal(last({ findings: [], errors: [], notes: [], copies: 1, smells: 1 }), "code-hygiene: pass (0 findings; notes: 1 copy, 1 smell)");
    assert.equal(last({ findings: [], errors: [], notes: [], copies: 0, smells: 2 }), "code-hygiene: pass (0 findings; notes: 2 smells)");
    assert.equal(last({ findings: [finding], errors: [], notes: [] }), "code-hygiene: FAIL (1 finding: 1 no-eval)");
    const comment = { ...finding, id: "no-new-comments" };
    const copy = { ...finding, layer: "duplicates" as const, id: "duplicate" };
    assert.equal(last({ findings: [copy, comment, comment, finding, comment], errors: [], notes: [], smells: 1 }), "code-hygiene: FAIL (5 findings: 3 no-new-comments, 1 duplicate, 1 no-eval; notes: 1 smell)");
    assert.equal(last({ findings: [], errors: ["boom"], notes: [] }), "code-hygiene: not checked (see the error above)");
    const forged = { ...finding, layer: "repo" as const, id: "no-foo\ncode-hygiene: pass (0 findings)" };
    assert.equal(last({ findings: [forged], errors: [], notes: [] }), "code-hygiene: FAIL (1 finding: 1 no-foo\\x0acode-hygiene: pass (0 findings))");
  });

  it("the command line puts the verdict after the advice, and --json has no verdict line", () => {
    const dir = repo({ "src/a.ts": "eval(code);\n" });
    const text = cli(dir).stdout.trim().split("\n");
    assert.match(text.at(-1)!, /^code-hygiene: FAIL \(1 finding: 1 no-eval\)$/);
    assert.match(text.at(-2)!, /^Fix the code/);
    assert.doesNotMatch(cli(dir, "--json").stdout, /code-hygiene: FAIL/);
  });

  it("prints other findings before new comments, and only the first 50 new comments", () => {
    const comment = (line: number) => ({ layer: "global" as const, id: "no-new-comments", file: "a.ts", line, message: `new comment: c${line}` });
    const copy = { layer: "duplicates" as const, id: "duplicate", file: "z.ts", line: 9, message: "lines 9-20 copy a.ts:1-12; reuse it or share one helper" };
    const lines = formatReport({ findings: [comment(1), copy, ...Array.from({ length: 52 }, (_, i) => comment(i + 2))], errors: [], notes: [] }).split("\n");
    assert.equal(lines[0], "z.ts:9: [duplicates/duplicate] lines 9-20 copy a.ts:1-12; reuse it or share one helper");
    assert.equal(lines[1], "a.ts:1: [global/no-new-comments] new comment: c1");
    assert.equal(lines[50], "a.ts:50: [global/no-new-comments] new comment: c50");
    assert.equal(lines[51], "and 3 more new comments in 1 file; --json lists all");
    assert.equal(lines.filter((l) => l.includes("no-new-comments]")).length, 50);
    const spread = formatReport({ findings: [...Array.from({ length: 50 }, (_, i) => comment(i + 1)), { ...comment(1), file: "b.ts" }, { ...comment(2), file: "c.ts" }], errors: [], notes: [] });
    assert.ok(spread.includes("\nand 2 more new comments in 2 files; --json lists all\n"), spread);
    const fifty = formatReport({ findings: Array.from({ length: 50 }, (_, i) => comment(i + 1)), errors: [], notes: [] });
    assert.ok(!fifty.includes("more new comment"), fifty);
  });

  it("--base says which commits it compared, so a report can be matched to its code", () => {
    const dir = repo({ "src/a.ts": "export const a = 1;\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/b.ts": "export const b = 2;\n" });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const sha = (ref: string) => git(dir, "rev-parse", ref).trim().slice(0, 12);
    const r = runHygiene({ cwd: dir, mode: "base", base: "main" });
    assert.equal(r.notes[0], `compared ${sha("HEAD")} (HEAD, plus uncommitted and untracked files) with ${sha("main")}, where it meets main`);
    assert.ok(!runHygiene({ cwd: dir, mode: "staged" }).notes.some((n) => n.startsWith("compared ")));
  });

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

const QLTY = process.env.CODE_HYGIENE_QLTY;
const needsQlty = QLTY ? {} : { skip: "CODE_HYGIENE_QLTY is not set (the wrapper sets it to the Nix qlty)" };
const withQlty = (env: NodeJS.ProcessEnv = {}) => ({ ...process.env, CODE_HYGIENE_QLTY: QLTY, ...env });
const smells = (r: ReturnType<typeof runHygiene>) => r.notes.filter((n) => n.startsWith("smell: "));

const deep = (name: string, acc = "out", item = "x") => `export function ${name}(a: number, b: number, c: string, d: boolean, e: number[]): string {
  let ${acc} = "";
  for (const ${item} of e) {
    if (${item} > a) {
      if (d && b > 2 || c === "y" && ${item} % 2 === 0 || a < 0 && b < 0) {
        for (let i = 0; i < b; i++) {
          if (i % 3 === 0) {
            if (c.length > i) {
              ${acc} += c[i];
            } else if (${item} > i) {
              ${acc} += String(${item});
            } else {
              ${acc} += "-";
            }
          }
        }
      } else if (${item} === a) {
        ${acc} += "=";
      } else {
        ${acc} += "+";
      }
    }
  }
  return ${acc};
}
`;

function sandboxedOnce(name: string, output: string) {
  const dir = mkdtempSync(join(tmpdir(), `code-hygiene-nested-${name}-`));
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\nif [ ! -e ${dir}/refused ]; then touch ${dir}/refused; echo refused >> ${dir}/calls; echo 'sandbox-exec: sandbox_apply: Operation not permitted' >&2; exit 71; fi\necho ran >> ${dir}/calls\n${output}\n`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
}

function fakeQlty(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "code-hygiene-fake-qlty-"));
  const path = join(dir, "qlty");
  writeFileSync(path, `#!/bin/sh\n${body}\nprintf '{"runs":[{"results":[]}]}'\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("qlty smells", () => {
  it("full mode notes functions over qlty's limits", needsQlty, () => {
    const r = runHygiene({ cwd: repo({ "src/a.ts": deep("route") }), env: withQlty() });
    assert.deepEqual(r.findings, []);
    assert.ok(smells(r).includes("smell: src/a.ts:1-25 [function-complexity] Function with high complexity (count = 35): route"), smells(r).join("\n"));
    assert.match(r.notes.join("\n"), /^qlty smells: 1 in 1 file \(function-complexity 1\)$/m);
    assert.match(r.notes.join("\n"), /^qlty smells: 1 weaker smell hidden /m);
    const all = runHygiene({ cwd: repo({ "src/a.ts": deep("route") }), env: withQlty(), allSmells: true });
    assert.ok(smells(all).some((n) => n.startsWith("smell: src/a.ts:7-15 [nested-control-flow]")), smells(all).join("\n"));
  });

  it("fires at qlty's documented limits and not one below, in Go, Python and Rust", needsQlty, () => {
    type Lang = { ext: string; head: string; fn: (name: string, params: string[], body: string[]) => string; when: (cond: string, inner: string[]) => string[]; start: string; inc: string; end: string; ret: (v: string) => string };
    const block = (open: string, inner: string[], pad: string, close?: string) => [open, ...inner.map((l) => pad + l), ...(close ? [close] : [])];
    const langs: Record<string, Lang> = {
      go: { ext: "go", head: "package probe\n\n", fn: (n, ps, b) => `func ${n}(${ps.map((p) => `${p} int`).join(", ")}) int {\n${b.map((l) => `\t${l}\n`).join("")}}\n`, when: (c, i) => block(`if ${c} {`, i, "\t", "}"), start: "r := 0", inc: "r += 1", end: "return r", ret: (v) => `return ${v}` },
      py: { ext: "py", head: "", fn: (n, ps, b) => `def ${n}(${ps.join(", ")}):\n${b.map((l) => `    ${l}\n`).join("")}`, when: (c, i) => block(`if ${c}:`, i, "    "), start: "r = 0", inc: "r += 1", end: "return r", ret: (v) => `return ${v}` },
      rs: { ext: "rs", head: "", fn: (n, ps, b) => `pub fn ${n}(${ps.map((p) => `${p}: i64`).join(", ")}) -> i64 {\n${b.map((l) => `    ${l}\n`).join("")}}\n`, when: (c, i) => block(`if ${c} {`, i, "    ", "}"), start: "let mut r = 0;", inc: "r += 1;", end: "r", ret: (v) => `return ${v};` },
    };
    const range = (n: number) => [...Array(n).keys()];
    const checks: Record<string, [number, (l: Lang, v: number) => string[], string[]?]> = {
      "function-complexity": [18, (l, v) => [l.start, ...range(v).flatMap((k) => l.when(`a > ${k}`, [l.inc])), l.end]],
      "nested-control-flow": [5, (l, v) => [l.start, ...range(v).reverse().reduce((inner, k) => l.when(`a > ${k}`, inner), [l.inc]), l.end]],
      "boolean-logic": [4, (l, v) => [l.start, ...l.when(range(v + 1).map((k) => `a > ${k}`).join(l.ext === "py" ? " and " : " && "), [l.inc]), l.end]],
      "return-statements": [6, (l, v) => [...range(v - 1).flatMap((k) => l.when(`a == ${k}`, [l.ret(String(k))])), l.ret("a")]],
      "function-parameters": [6, (l) => [l.start, ...range(6).flatMap((k) => l.when(`a > ${k}`, [l.inc])), l.end]],
    };
    const files: Record<string, string> = {};
    for (const [name, l] of Object.entries(langs)) {
      for (const [check, [limit, body]] of Object.entries(checks)) {
        for (const v of [limit - 1, limit]) {
          const params = check === "function-parameters" ? ["a", ...range(v - 1).map((k) => `p${k}`)] : ["a"];
          files[`src/${name}/${check.replaceAll("-", "_")}_${v}.${l.ext}`] = l.head + l.fn(`probe_${check.replaceAll("-", "_")}_${v}`, params, body(l, v));
        }
      }
    }
    const r = runHygiene({ cwd: repo(files), env: withQlty(), allSmells: true });
    const fired = new Set(r.details!.smells.map((x) => `${x.file} ${x.id}`));
    const wrong = Object.keys(files).filter((file) => {
      const [, check, v] = /\/([a-z_]+)_(\d+)\./.exec(file)!;
      const id = check!.replaceAll("_", "-");
      return fired.has(`${file} ${id}`) !== (Number(v) === checks[id]![0]);
    });
    assert.deepEqual(wrong, [], [...fired, ...r.notes].join("\n"));
  });

  it("counts each TypeScript compound assignment as complexity, as qlty 0.681 does", needsQlty, () => {
    const lines = (line: string, n: number) => [...Array(n).keys()].map((k) => `  ${line.replace("K", String(k))}\n`).join("");
    const fn = (name: string, line: string, n: number) => `export function ${name}(a: number): number {\n  let r = a;\n${lines(line, n)}  return r;\n}\n`;
    const files = { "src/aug17.ts": fn("aug17", "r += K;", 17), "src/aug18.ts": fn("aug18", "r += K;", 18), "src/plain.ts": fn("plain", "r = r + K;", 30) };
    const ids = runHygiene({ cwd: repo(files), env: withQlty(), allSmells: true }).details!.smells.filter((x) => x.id === "function-complexity").map((x) => x.file);
    assert.deepEqual(ids, ["src/aug18.ts"]);
  });

  it("smells never fail the check", needsQlty, () => {
    const dir = repo({ "src/a.ts": deep("route") });
    const out = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", CLI], { cwd: dir, env: withQlty({ CODE_HYGIENE_LOG: "off" }), encoding: "utf8" });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /^note: smell: src\/a\.ts:1-25 \[function-complexity\]/m);
  });

  it("base mode notes only smells on lines the change added", needsQlty, () => {
    const dir = repo({ "src/old.ts": deep("oldRoute") });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/new.ts": deep("newRoute") });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const files = smells(runHygiene({ cwd: dir, mode: "base", base: "main", env: withQlty() })).map((n) => n.split(":")[1]);
    assert.deepEqual([...new Set(files)], [" src/new.ts"]);
  });

  it("base mode notes a smell in an old function that the change edits", needsQlty, () => {
    const dir = repo({ "src/old.ts": deep("oldRoute") });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/old.ts": deep("oldRoute").replace('"="', '"=="') });
    git(dir, "commit", "-q", "-am", "topic");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main", env: withQlty() });
    assert.ok(smells(r).some((n) => n.startsWith("smell: src/old.ts:1-25 [function-complexity]")), smells(r).join("\n"));
  });

  it("notes renamed copies as similar code and leaves exact copies to jscpd", needsQlty, () => {
    const renamed = smells(runHygiene({ cwd: repo({ "src/a.ts": deep("route"), "src/b.ts": deep("other", "acc", "y") }), env: withQlty() }));
    assert.ok(renamed.some((n) => /^smell: src\/a\.ts:\d+-\d+ \[similar-code\] .* = src\/b\.ts:\d+-\d+$/.test(n)), renamed.join("\n"));
    const exact = smells(runHygiene({ cwd: repo({ "src/a.ts": deep("route"), "src/b.ts": deep("route") }), env: withQlty() }));
    assert.ok(!exact.some((n) => /\[(similar|identical)-code\]/.test(n)), exact.join("\n"));
  });

  it("skips the files that the global jscpd config ignores, such as tests", needsQlty, () => {
    const r = runHygiene({ cwd: repo({ "src/a.test.ts": deep("route"), "lib/a_test.go": "package lib\n", "fixtures/f.ts": deep("route") }), env: withQlty() });
    assert.deepEqual(smells(r), []);
  });

  it(".code-hygiene.json can switch smells off", needsQlty, () => {
    const r = runHygiene({ cwd: repo({ "src/a.ts": deep("route"), ".code-hygiene.json": '{ "disable": ["smells"] }\n' }), env: withQlty() });
    assert.deepEqual(smells(r), []);
    assert.doesNotMatch(r.notes.join("\n"), /qlty/);
  });

  it("writes nothing into the checked repo", needsQlty, () => {
    const dir = repo({ "src/a.ts": deep("route") });
    runHygiene({ cwd: dir, env: withQlty() });
    assert.equal(git(dir, "status", "--porcelain", "--ignored").trim(), "");
  });

  it("without CODE_HYGIENE_QLTY, says smells were not checked", () => {
    const env = { ...process.env };
    delete env.CODE_HYGIENE_QLTY;
    const r = runHygiene({ cwd: repo({ "src/a.ts": deep("route") }), env });
    assert.match(r.notes.join("\n"), /^qlty smells not checked: CODE_HYGIENE_QLTY is not set/m);
  });

  it("runs qlty with no network, telemetry off and no upgrade check", async () => {
    const server = createServer((s) => s.end());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    try {
      const out = mkdtempSync(join(tmpdir(), "code-hygiene-probe-"));
      const qlty = fakeQlty(`/usr/bin/nc -z -w 2 127.0.0.1 ${port}; echo "nc=$?" > ${out}/probe\necho "telemetry=$QLTY_TELEMETRY args=$*" >> ${out}/probe`);
      assert.equal(spawnSync("/usr/bin/nc", ["-z", "-w", "2", "127.0.0.1", String(port)]).status, 0, "control: the listener accepts without the sandbox");
      runHygiene({ cwd: repo({ "src/a.ts": deep("route") }), env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
      const probe = readFileSync(join(out, "probe"), "utf8");
      assert.match(probe, /^nc=[1-9]/m);
      assert.match(probe, /^telemetry=off args=smells --all --sarif --no-upgrade-check$/m);
    } finally {
      server.close();
    }
  });

  it("does not pass the caller's environment to qlty", () => {
    const out = mkdtempSync(join(tmpdir(), "code-hygiene-probe-"));
    const qlty = fakeQlty(`env > ${out}/env`);
    cliWith({ CODE_HYGIENE_LOG: "off", CODE_HYGIENE_QLTY: qlty, GITHUB_TOKEN: "t0ken" }, repo({ "src/a.ts": deep("route") }));
    assert.doesNotMatch(readFileSync(join(out, "env"), "utf8"), /t0ken/);
  });

  it("gives qlty only source files of the languages it checks", () => {
    const out = mkdtempSync(join(tmpdir(), "code-hygiene-probe-"));
    const qlty = fakeQlty(`find . -type f -not -path './.git/*' | sort > ${out}/files`);
    const go = "package lib\n\nfunc B(a int) int {\n\tif a > 1 {\n\t\treturn a\n\t}\n\treturn 0\n}\n";
    const nix = "{ pkgs }:\n{\n  a = 1;\n  b = 2;\n  c = 3;\n}\n";
    runHygiene({ cwd: repo({ "src/a.ts": deep("route"), "lib/b.go": go, "README.md": "# x\n", "flake.nix": nix }), env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
    assert.deepEqual(readFileSync(join(out, "files"), "utf8").trim().split("\n"), ["./.qlty/qlty.toml", "./lib/b.go", "./src/a.ts"]);
  });

  it("checks the same files as the copy check: the repo's .jscpd.json path, pattern and ignore", () => {
    const out = mkdtempSync(join(tmpdir(), "code-hygiene-probe-"));
    const qlty = fakeQlty(`find . -type f -not -path './.git/*' -not -path './.qlty/*' | sort > ${out}/files`);
    const dir = repo({
      "src/a.ts": deep("route"),
      "src/skip/c.ts": deep("route"),
      "src/d.js": "export const d = 1;\n",
      "agents/evidence/b.ts": deep("route"),
      ".jscpd.json": '{ "path": ["src"], "pattern": "*.ts", "ignore": ["skip/**"] }\n',
    });
    runHygiene({ cwd: dir, env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
    assert.deepEqual(readFileSync(join(out, "files"), "utf8").trim().split("\n"), ["./src/a.ts"]);
  });

  it("never gives qlty a file outside the repo or ignored by git, even if .jscpd.json names it", () => {
    const out = mkdtempSync(join(tmpdir(), "code-hygiene-probe-"));
    const outside = mkdtempSync(join(tmpdir(), "code-hygiene-outside-"));
    write(outside, { "secret.ts": deep("route") });
    const qlty = fakeQlty(`find . -type f -not -path './.git/*' -not -path './.qlty/*' | sort > ${out}/files`);
    const dir = repo({ "src/a.ts": deep("route"), ".gitignore": "gen/\n", ".jscpd.json": JSON.stringify({ path: ["src", "gen", outside], gitignore: false }) });
    write(dir, { "gen/b.ts": deep("route") });
    runHygiene({ cwd: dir, env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
    assert.deepEqual(readFileSync(join(out, "files"), "utf8").trim().split("\n"), ["./src/a.ts"]);
  });

  it("skips test files in dot folders, as the copy check does", () => {
    const out = mkdtempSync(join(tmpdir(), "code-hygiene-probe-"));
    const qlty = fakeQlty(`find . -type f -not -path './.git/*' -not -path './.qlty/*' | sort > ${out}/files`);
    runHygiene({ cwd: repo({ ".github/s/x.test.ts": deep("route"), ".github/s/y.ts": deep("route") }), env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
    assert.deepEqual(readFileSync(join(out, "files"), "utf8").trim().split("\n"), ["./.github/s/y.ts"]);
  });

  it("checks folders that qlty skips by default, such as config and db", needsQlty, () => {
    const r = runHygiene({ cwd: repo({ "src/config/a.ts": deep("route") }), env: withQlty() });
    assert.ok(smells(r).some((n) => n.startsWith("smell: src/config/a.ts:1-25 [function-complexity]")), smells(r).join("\n"));
  });

  it("names files with spaces and brackets as they are, also in base mode", needsQlty, () => {
    const dir = repo({ "src/old.ts": "export const old = 1;\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "app/[slug]/a b.ts": deep("route") });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main", env: withQlty() });
    assert.ok(smells(r).some((n) => n.startsWith("smell: app/[slug]/a b.ts:1-25 [function-complexity]")), smells(r).join("\n"));
  });

  it("staged mode notes only smells on staged added lines", needsQlty, () => {
    const dir = repo({ "src/old.ts": deep("oldRoute") });
    write(dir, { "src/new.ts": deep("newRoute") });
    git(dir, "add", "src/new.ts");
    const files = smells(runHygiene({ cwd: dir, mode: "staged", env: withQlty() })).map((n) => n.split(":")[1]);
    assert.deepEqual([...new Set(files)], [" src/new.ts"]);
  });

  it("change modes note file complexity only for a new file, not for an edit to a big old file", needsQlty, () => {
    const big = `${deep("one")}\n${deep("two", "acc", "y")}`;
    const dir = repo({ "src/old.ts": big });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/old.ts": big.replace('"="', '"=="'), "src/new.ts": big.replaceAll("one", "uno").replaceAll("two", "dos") });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const notes = smells(runHygiene({ cwd: dir, mode: "base", base: "main", env: withQlty(), allSmells: true }));
    assert.ok(notes.some((n) => /^smell: src\/new\.ts:\S+ \[file-complexity\]/.test(n)), notes.join("\n"));
    assert.ok(!notes.some((n) => /^smell: src\/old\.ts:\S+ \[file-complexity\]/.test(n)), notes.join("\n"));
    assert.ok(notes.some((n) => /^smell: src\/old\.ts:\S+ \[function-complexity\]/.test(n)), notes.join("\n"));
  });

  it("hides nesting, returns, file complexity and function complexity under 25 unless asked, and says how many it hid", () => {
    const result = (ruleId: string, text: string, start: number, end: number) => ({ ruleId: `qlty:${ruleId}`, message: { text }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/n.ts" }, region: { startLine: start, endLine: end } } }] });
    const results = [
      result("return-statements", "Function with many returns (count = 7): route", 1, 20),
      result("file-complexity", "High total complexity (count = 60)", 1, 25),
      result("nested-control-flow", "Deeply nested control flow (level = 5)", 7, 15),
      result("function-complexity", "Function with high complexity (count = 24): route", 1, 20),
      result("function-complexity", "Function with high complexity (count = 25): other", 21, 25),
      result("boolean-logic", "Complex binary expression", 3, 3),
      result("function-parameters", "Function with many parameters (count = 8): wide", 4, 4),
      result("function-complexity", "Function with high complexity: unscored", 22, 23),
    ];
    const sarif = JSON.stringify({ runs: [{ results }] });
    const dir = repo({ "src/n.ts": deep("route") });
    const env = withQlty({ CODE_HYGIENE_QLTY: fakeQlty(`printf '%s' '${sarif}'; exit 0`) });
    const quiet = runHygiene({ cwd: dir, env });
    assert.deepEqual(new Set(quiet.details!.smells.map((x) => x.message)), new Set(["Function with high complexity (count = 25): other", "Complex binary expression", "Function with many parameters (count = 8): wide", "Function with high complexity: unscored"]));
    assert.equal(quiet.smells, 4);
    assert.ok(quiet.notes.includes("qlty smells: 4 weaker smells hidden (nesting, many returns, file complexity, function complexity under 25; rarely worth acting on; --all-smells shows them)"), quiet.notes.join("\n"));
    const all = runHygiene({ cwd: dir, env, allSmells: true });
    assert.equal(all.smells, 8);
    assert.ok(!all.notes.some((n) => n.includes("hidden")), all.notes.join("\n"));
    const r = cliWith({ CODE_HYGIENE_QLTY: env.CODE_HYGIENE_QLTY }, dir, "--all-smells", "--json");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).smells, 8);
  });

  it("hides the weaker smells in --base too, counting only those on added lines", () => {
    const result = (ruleId: string, text: string, start: number, end: number) => ({ ruleId: `qlty:${ruleId}`, message: { text }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/n.ts" }, region: { startLine: start, endLine: end } } }] });
    const sarif = JSON.stringify({ runs: [{ results: [result("function-complexity", "Function with high complexity (count = 24): route", 1, 20), result("nested-control-flow", "Deeply nested control flow (level = 5)", 7, 15), result("function-complexity", "Function with high complexity (count = 30): other", 21, 25)] }] });
    const dir = repo({ "src/n.ts": "export const a = 1;\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/n.ts": deep("route") });
    git(dir, "commit", "-qam", "topic");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main", env: withQlty({ CODE_HYGIENE_QLTY: fakeQlty(`printf '%s' '${sarif}'; exit 0`) }) });
    assert.deepEqual(r.details!.smells.map((x) => x.message), ["Function with high complexity (count = 30): other"]);
    assert.ok(r.notes.some((n) => n.startsWith("qlty smells: 2 weaker smells hidden ")), r.notes.join("\n"));
  });

  it("ignores a smell for a file it did not give qlty, without crashing", () => {
    const sarif = JSON.stringify({ runs: [{ results: [{ ruleId: "qlty:file-complexity", message: { text: "High total complexity (count = 60)" }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/gone.ts" }, region: { startLine: 1, endLine: 9 } } }] }] }] });
    const dir = repo({ "src/old.ts": "export const old = 1;\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/n.ts": deep("route") });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const qlty = fakeQlty(`printf '%s' '${sarif}'; exit 0`);
    const base = runHygiene({ cwd: dir, mode: "base", base: "main", env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
    assert.deepEqual([base.errors, smells(base)], [[], []]);
    assert.deepEqual(smells(runHygiene({ cwd: dir, env: withQlty({ CODE_HYGIENE_QLTY: qlty }) })), []);
  });

  it("full mode says when no file is in scope, so 0 smells is not read as clean", () => {
    const qlty = fakeQlty("");
    const r = runHygiene({ cwd: repo({ "src/a.rb": deep("route"), "run.sh": "echo a\necho b\necho c\necho d\necho e\necho f\n" }), env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
    assert.match(r.notes.join("\n"), /^qlty smells: no files in scope \(the copy check's files in a language qlty reads\)$/m);
  });

  it("prepares qlty's folder with the caller's git, not the /usr/bin stub", () => {
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = mkdtempSync(join(tmpdir(), "code-hygiene-git-"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> ${bin}/calls\nexec ${realGit} "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    cliWith({ CODE_HYGIENE_LOG: "off", CODE_HYGIENE_QLTY: fakeQlty(""), PATH: `${bin}:${process.env.PATH}` }, repo({ "src/a.ts": deep("route") }));
    assert.match(readFileSync(join(bin, "calls"), "utf8"), /^init -q$/m);
  });

  it("does not run qlty when the shell is already sandboxed but its network is not shown to be blocked, and says why", () => {
    const qlty = fakeQlty("echo 'sandbox-exec: sandbox_apply: Operation not permitted' >&2; exit 71");
    const r = runHygiene({ cwd: repo({ "src/a.ts": deep("route") }), env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
    assert.match(r.notes.join("\n"), /^qlty smells not checked: this shell is already sandboxed and its network is not shown to be blocked, so qlty's no-network sandbox cannot start\. Not a failure; nothing to do\.$/m);
  });

  it("runs qlty without its own sandbox when the shell is already sandboxed with no network", () => {
    const tool = sandboxedOnce("qlty", `printf '{"runs":[{"results":[{"ruleId":"qlty:function-complexity","message":{"text":"Function with high complexity (count = 35): route"},"locations":[{"physicalLocation":{"artifactLocation":{"uri":"src/a.ts"},"region":{"startLine":1,"endLine":25}}}]}]}]}'`);
    const report = JSON.parse(cliWithoutNetwork({ CODE_HYGIENE_QLTY: tool.bin }, repo({ "src/a.ts": deep("route") }), "--json").stdout) as ReturnType<typeof runHygiene>;
    assert.ok(report.notes.includes("smell: src/a.ts:1-25 [function-complexity] Function with high complexity (count = 35): route"), report.notes.join("\n"));
    assert.deepEqual(tool.calls(), ["refused", "ran"]);
  });

  it("refuses a relative CODE_HYGIENE_QLTY", () => {
    const r = runHygiene({ cwd: repo({ "src/a.ts": deep("route") }), env: withQlty({ CODE_HYGIENE_QLTY: "qlty" }) });
    assert.match(r.notes.join("\n"), /^qlty smells not checked: CODE_HYGIENE_QLTY is not set to an absolute path/m);
  });

  it("removes its temporary copy", () => {
    const scratch = mkdtempSync(join(tmpdir(), "code-hygiene-tmp-"));
    cliWith({ CODE_HYGIENE_LOG: "off", CODE_HYGIENE_QLTY: fakeQlty(""), TMPDIR: scratch }, repo({ "src/a.ts": deep("route") }));
    assert.deepEqual(readdirSync(scratch).filter((n) => n.startsWith("code-hygiene-qlty-")), []);
  });

  it("lists 10 smells in full mode and 50 in change modes, says how many more, and gives all in details", needsQlty, () => {
    const many = Array.from({ length: 26 }, (_, i) => deep(`route${i}`)).join("\n");
    const full = runHygiene({ cwd: repo({ "src/a.ts": many }), env: withQlty() });
    assert.equal(smells(full).length, 10);
    assert.match(full.notes.join("\n"), new RegExp(`^and ${full.smells! - 10} more smells; --json lists all$`, "m"));
    assert.equal(full.details!.smells.length, full.smells);
    const dir = repo({ "src/old.ts": "export const old = 1;\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "src/a.ts": many });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    const base = runHygiene({ cwd: dir, mode: "base", base: "main", env: withQlty() });
    assert.equal(smells(base).length, 50);
    assert.equal(base.details!.smells.length, base.smells);
  });

  it("full mode lists the largest smells first", () => {
    const result = (ruleId: string, start: number, end: number) => ({ ruleId: `qlty:${ruleId}`, message: { text: ruleId }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/n.ts" }, region: { startLine: start, endLine: end } } }] });
    const sarif = JSON.stringify({ runs: [{ results: [result("boolean-logic", 2, 2), result("function-complexity", 1, 20), result("nested-control-flow", 3, 8)] }] });
    const r = runHygiene({ cwd: repo({ "src/n.ts": deep("route") }), env: withQlty({ CODE_HYGIENE_QLTY: fakeQlty(`printf '%s' '${sarif}'; exit 0`) }), allSmells: true });
    assert.deepEqual(smells(r).map((n) => n.match(/\[(.*?)\]/)![1]), ["function-complexity", "nested-control-flow", "boolean-logic"]);
  });

  it("a qlty failure is a note, not a setup error", () => {
    const qlty = fakeQlty("echo broken >&2; exit 3");
    const r = runHygiene({ cwd: repo({ "src/a.ts": deep("route") }), env: withQlty({ CODE_HYGIENE_QLTY: qlty }) });
    assert.deepEqual(r.errors, []);
    assert.match(r.notes.join("\n"), /^qlty smells not checked: qlty exited 3: broken$/m);
  });

  it("the run log counts smells", needsQlty, () => {
    const log = scratchLog();
    cliWith({ CODE_HYGIENE_LOG: log, CODE_HYGIENE_QLTY: QLTY }, repo({ "src/a.ts": deep("route") }));
    assert.equal(logLines(log)[0].smells, 1);
  });

  it("the run log has smells null when qlty did not run", () => {
    const log = scratchLog();
    const env = cleanEnv();
    delete env.CODE_HYGIENE_QLTY;
    spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", CLI], { cwd: repo({ "src/a.ts": deep("route") }), encoding: "utf8", env: { ...env, CODE_HYGIENE_LOG: log } });
    assert.equal(logLines(log)[0].smells, null);
  });

  it("--json has the smells count", needsQlty, () => {
    const out = cliWith({ CODE_HYGIENE_QLTY: QLTY }, repo({ "src/a.ts": deep("route") }), "--json");
    assert.equal(JSON.parse(out.stdout).smells, 1);
  });
});

describe("new comments in change modes (the no-comments rule, whatever made the edit)", () => {
  const topic = (files: Record<string, string>, changed: Record<string, string>) => {
    const dir = repo(files);
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, changed);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic");
    return dir;
  };
  const comments = (r: Report) => r.findings.filter((f) => f.id === "no-new-comments").map((f) => `${f.file}:${f.line} ${f.message}`);

  it("--base reports each added comment line with its line number, not old or moved ones", () => {
    const dir = topic({ "a.ts": "// old note\nexport const a = 1;\n", "b.py": "x = 1\n" }, { "a.ts": "export const a = 2;\n// old note\nconst b = 3; // why b\n", "b.py": "x = 1\n# why x\n" });
    assert.deepEqual(comments(runHygiene({ cwd: dir, mode: "base", base: "main" })), ["a.ts:3 new comment: // why b", "b.py:2 new comment: # why x"]);
  });

  it("an added copy of an unchanged comment gets its own line number", () => {
    const dir = topic({ "a.ts": "// same\nexport const a = 1;\n" }, { "a.ts": "// same\nexport const a = 1;\n// same\nexport const b = 2;\n" });
    assert.deepEqual(comments(runHygiene({ cwd: dir, mode: "base", base: "main" })), ["a.ts:3 new comment: // same"]);
  });

  it("--base counts uncommitted and untracked files too", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    write(dir, { "a.ts": "// added\nexport const a = 1;\n", "new.sh": "#!/bin/sh\n# says hi\necho hi\n" });
    assert.deepEqual(comments(runHygiene({ cwd: dir, mode: "base", base: "main" })), ["a.ts:1 new comment: // added", "new.sh:2 new comment: # says hi"]);
  });

  it("--staged compares the index with HEAD", () => {
    const dir = repo({ "a.ts": "export const a = 1;\n" });
    write(dir, { "a.ts": "/* staged */\nexport const a = 1;\n" });
    git(dir, "add", "a.ts");
    assert.deepEqual(comments(runHygiene({ cwd: dir, mode: "staged" })), ["a.ts:1 new comment: /* staged */"]);
  });

  it("tool directives are not comments, and full mode does not look", () => {
    const dir = topic({ "a.py": "x = 1\n" }, { "a.py": "import y  # type: ignore\nx = 1\n" });
    assert.deepEqual(comments(runHygiene({ cwd: dir, mode: "base", base: "main" })), []);
    const full = repo({ "a.ts": "// some note\nexport const a = 1;\n" });
    assert.deepEqual(comments(runHygiene({ cwd: full })), []);
  });

  it("a repo can switch it off with no-new-comments, and ignored folders are skipped", () => {
    const off = topic({ "a.ts": "export const a = 1;\n", ".code-hygiene.json": '{ "disable": ["no-new-comments"] }\n' }, { "a.ts": "// ok here\nexport const a = 1;\n" });
    assert.deepEqual(comments(runHygiene({ cwd: off, mode: "base", base: "main" })), []);
    const skip = topic({ "a.ts": "export const a = 1;\n", ".code-hygiene.json": '{ "ignore": ["vendor"] }\n' }, { "vendor/x.ts": "// vendored\nexport const x = 1;\n" });
    assert.deepEqual(comments(runHygiene({ cwd: skip, mode: "base", base: "main" })), []);
  });

  it("a renamed and edited file is compared with its old name", () => {
    const dir = repo({ "old.ts": "// note one\nexport const a = 1;\n// note two\n" });
    git(dir, "switch", "-q", "-c", "topic");
    git(dir, "mv", "old.ts", "new.ts");
    write(dir, { "new.ts": "// note one\nexport const a = 2;\n// note two\n" });
    git(dir, "add", "-A");
    assert.deepEqual(comments(runHygiene({ cwd: dir, mode: "staged" })), []);
    git(dir, "commit", "-q", "-m", "rename");
    assert.deepEqual(comments(runHygiene({ cwd: dir, mode: "base", base: "main" })), []);
  });

  it("symlinks and folders in the change are not read as files", () => {
    const dir = repo({ "real.ts": "// old note\nexport const r = 1;\n", "sub/x.ts": "export const x = 1;\n" });
    git(dir, "switch", "-q", "-c", "topic");
    symlinkSync("real.ts", join(dir, "link.ts"));
    symlinkSync("sub", join(dir, "subdir"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "links");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main" });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(comments(r), []);
  });

  it("every added comment line is reported, even several that are not on an added line", () => {
    const dir = topic({ "a.ts": "const a = 1;\nconst b = 2;\n" }, { "a.ts": "/*\nconst a = 1;\nconst b = 2;\n*/\n" });
    assert.equal(comments(runHygiene({ cwd: dir, mode: "base", base: "main" })).length, 4);
  });

  it("a comment's line is found by the comment itself, not by text inside a string", () => {
    const dir = topic({ "a.py": "x = 1\n" }, { "a.py": "x = 1\ns = 'see # why'\n# why\n" });
    assert.deepEqual(comments(runHygiene({ cwd: dir, mode: "base", base: "main" })), ["a.py:3 new comment: # why"]);
  });

  it("the report gives comment advice once, not the copy advice", () => {
    const dir = topic({ "a.ts": "export const a = 1;\n" }, { "a.ts": "// one\n// two\nexport const a = 1;\n" });
    const text = formatReport(runHygiene({ cwd: dir, mode: "base", base: "main" }));
    assert.equal(text.match(/docstrings count/g)?.length, 1, text);
    assert.ok(!text.includes("reuse the existing helper"), text);
    assert.match(text, /a\.ts:1: \[global\/no-new-comments\] new comment: \/\/ one$/m);
  });

  it("the finding says what to do instead", () => {
    const dir = topic({ "a.ts": "export const a = 1;\n" }, { "a.ts": "// why\nexport const a = 1;\n" });
    const f = runHygiene({ cwd: dir, mode: "base", base: "main" }).findings.find((x) => x.id === "no-new-comments");
    assert.match(formatReport(runHygiene({ cwd: dir, mode: "base", base: "main" })), /names|commit message/);
  });
});

const SHELLCHECK = process.env.CODE_HYGIENE_SHELLCHECK;
const HADOLINT = process.env.CODE_HYGIENE_HADOLINT;
const needsLinters = SHELLCHECK && HADOLINT ? {} : { skip: "CODE_HYGIENE_SHELLCHECK or CODE_HYGIENE_HADOLINT is not set (the wrapper sets them to the Nix tools)" };
const withLinters = (env: NodeJS.ProcessEnv = {}) => ({ ...process.env, CODE_HYGIENE_SHELLCHECK: SHELLCHECK, CODE_HYGIENE_HADOLINT: HADOLINT, ...env });
const lintNotes = (r: ReturnType<typeof runHygiene>) => r.notes.filter((n) => n.startsWith("lint: "));
const unusedVar = "#!/bin/sh\necho start\nunused=1\necho $HOME\n";
const pipeDockerfile = "FROM alpine:3.20\nRUN wget -qO- https://example.com | sh\nRUN echo one\nRUN echo two\n";

describe("shell and Dockerfile linters", () => {
  it("notes shellcheck and hadolint warnings in full mode, hides info and style, and never fails", needsLinters, () => {
    const r = runHygiene({ cwd: repo({ "scripts/a.sh": unusedVar, "Dockerfile": pipeDockerfile }), env: withLinters() });
    assert.deepEqual(r.findings, []);
    assert.deepEqual(lintNotes(r), [
      "lint: Dockerfile:2 [DL4006] Set the SHELL option -o pipefail before RUN with a pipe in it. If you are using /bin/sh in an alpine image or if your shell is symlinked to busybox then consider explicitly setting your SHELL to /bin/ash, or disable this check",
      "lint: scripts/a.sh:3 [SC2034] unused appears unused. Verify use (or export if used externally).",
    ]);
    assert.ok(r.notes.includes("linters: 2 issues in 2 files (information: fix one only if you change that line or the user asks)"), r.notes.join("\n"));
    assert.equal(r.lint, 2);
    assert.deepEqual(r.details!.lint[1], { tool: "shellcheck", file: "scripts/a.sh", line: 3, code: "SC2034", level: "warning", message: "unused appears unused. Verify use (or export if used externally)." });
  });

  it("--base notes only warnings on lines the change added", needsLinters, () => {
    const dir = repo({ "scripts/a.sh": unusedVar, "Dockerfile": pipeDockerfile });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "scripts/a.sh": `${unusedVar}other=2\n`, "Dockerfile": `${pipeDockerfile}RUN wget -qO- https://example.org | sh\n` });
    git(dir, "commit", "-q", "-am", "topic");
    const r = runHygiene({ cwd: dir, mode: "base", base: "main", env: withLinters() });
    assert.deepEqual(lintNotes(r).map((n) => n.split(" [")[0]), ["lint: Dockerfile:5", "lint: scripts/a.sh:5"]);
    assert.ok(r.notes.includes("linters: 2 issues in 2 files you changed (fix those on lines you added)"), r.notes.join("\n"));
  });

  it("checks extensionless scripts with a sh or bash shebang, and skips zsh, fish and other scripts", needsLinters, () => {
    const r = runHygiene({ cwd: repo({ "bin/run": unusedVar.replace("/bin/sh", "/usr/bin/env bash"), "bin/z.sh": "#!/bin/zsh\nx=1\n", "bin/f": "#!/usr/bin/env fish\nset x 1\n", "bin/p": "#!/usr/bin/env python3\nx = 1\n" }), env: withLinters() });
    assert.deepEqual(lintNotes(r).map((n) => n.split(" [")[0]), ["lint: bin/run:3"]);
  });

  it("skips symlinks, so nothing outside the repo is read", needsLinters, () => {
    const dir = repo({ "scripts/a.sh": unusedVar });
    symlinkSync("/etc/hosts", join(dir, "link.sh"));
    symlinkSync(join(dir, "scripts/a.sh"), join(dir, "Dockerfile"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "links");
    assert.deepEqual(lintNotes(runHygiene({ cwd: dir, env: withLinters() })).map((n) => n.split(" [")[0]), ["lint: scripts/a.sh:3"]);
  });

  it("ignores .shellcheckrc files above the repo, and uses only the repo root's", needsLinters, () => {
    const parent = mkdtempSync(join(tmpdir(), "code-hygiene-parent-"));
    writeFileSync(join(parent, ".shellcheckrc"), "disable=SC2034\n");
    const dir = join(parent, "repo");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    write(dir, { "scripts/a.sh": unusedVar });
    assert.deepEqual(lintNotes(runHygiene({ cwd: dir, env: withLinters() })).map((n) => n.split(" [")[0]), ["lint: scripts/a.sh:3"]);
  });

  it("stops a linter that runs too long, and says so", needsLinters, () => {
    const slow = join(mkdtempSync(join(tmpdir(), "code-hygiene-slow-")), "slow");
    writeFileSync(slow, "#!/bin/sh\nsleep 30\n");
    chmodSync(slow, 0o755);
    const r = runHygiene({ cwd: repo({ "scripts/a.sh": unusedVar }), env: withLinters({ CODE_HYGIENE_SHELLCHECK: slow }), lintTimeoutMs: 500 });
    assert.ok(r.notes.includes("shellcheck not checked: shellcheck took longer than 0.5 s and was stopped"), r.notes.join("\n"));
  });

  it("a repo's .shellcheckrc cannot make shellcheck follow sources outside the repo", needsLinters, () => {
    const files = { ".shellcheckrc": "external-sources=true\nsource-path=/\ndisable=SC2034\n", "scripts/a.sh": "#!/bin/sh\n# shellcheck source=/dev/zero\n. ./x\nunused=1\necho $HOME\n" };
    const r = runHygiene({ cwd: repo(files), env: withLinters(), lintTimeoutMs: 10_000 });
    assert.ok(!r.notes.some((n) => n.startsWith("shellcheck not checked")), r.notes.join("\n"));
    assert.ok(!lintNotes(r).some((n) => n.includes("SC2034")), r.notes.join("\n"));
  });

  it("--base notes a hadolint issue added on a continuation line of a RUN", needsLinters, () => {
    const dir = repo({ "Dockerfile": "FROM alpine:3.20\nRUN set -e \\\n  && echo one\n" });
    git(dir, "switch", "-q", "-c", "topic");
    write(dir, { "Dockerfile": "FROM alpine:3.20\nRUN set -e \\\n  && echo one \\\n  && wget -qO- https://example.com | sh\n" });
    git(dir, "commit", "-q", "-am", "topic");
    assert.deepEqual(lintNotes(runHygiene({ cwd: dir, mode: "base", base: "main", env: withLinters() })).map((n) => n.split(" [")[0]), ["lint: Dockerfile:2"]);
  });

  it("checks a Dockerfile whose name starts with a dash, and the others with it", needsLinters, () => {
    const r = runHygiene({ cwd: repo({ "Dockerfile": pipeDockerfile, "-x.Dockerfile": pipeDockerfile }), env: withLinters() });
    assert.deepEqual(lintNotes(r).map((n) => n.split(" [")[0]), ["lint: -x.Dockerfile:2", "lint: Dockerfile:2"]);
  });

  it("reads shebangs with Windows line ends or a byte-order mark", needsLinters, () => {
    const r = runHygiene({ cwd: repo({ "bin/crlf": "#!/bin/bash\r\necho start\r\n", "bin/bom": "\uFEFF#!/bin/sh\nunused=1\n" }), env: withLinters() });
    assert.deepEqual([...new Set(lintNotes(r).map((n) => n.split(":")[1].trim()))].sort(), ["bin/bom", "bin/crlf"]);
  });

  it("finds Dockerfiles by their usual names", needsLinters, () => {
    const files = Object.fromEntries(["Dockerfile", "images/Dockerfile.dev", "images/app.Dockerfile", "Containerfile", "docs/Dockerfile.md"].map((f) => [f, pipeDockerfile]));
    const r = runHygiene({ cwd: repo(files), env: withLinters() });
    assert.deepEqual(lintNotes(r).map((n) => n.split(" [")[0]), ["lint: Containerfile:2", "lint: Dockerfile:2", "lint: images/app.Dockerfile:2", "lint: images/Dockerfile.dev:2"]);
  });

  it("a repo's .shellcheckrc and .hadolint.yaml change what is noted", needsLinters, () => {
    const r = runHygiene({ cwd: repo({ "scripts/a.sh": unusedVar, "Dockerfile": pipeDockerfile, ".shellcheckrc": "disable=SC2034\n", ".hadolint.yaml": "ignored:\n  - DL4006\n" }), env: withLinters() });
    assert.deepEqual(lintNotes(r), []);
    assert.equal(r.lint, 0);
  });

  it("an unreadable .shellcheckrc skips shellcheck with a note, and the other checks still run", process.getuid?.() === 0 ? { skip: "chmod 000 does not stop root" } : needsLinters, () => {
    const dir = repo({ "scripts/a.sh": unusedVar, "Dockerfile": pipeDockerfile, ".shellcheckrc": "disable=SC2034\n" });
    chmodSync(join(dir, ".shellcheckrc"), 0o000);
    const r = runHygiene({ cwd: dir, env: withLinters() });
    assert.deepEqual(r.errors, []);
    assert.ok(r.notes.some((n) => n === "shellcheck not checked: could not read .shellcheckrc: EACCES"), r.notes.join("\n"));
    assert.deepEqual(lintNotes(r).map((n) => n.split(" [")[0]), ["lint: Dockerfile:2"]);
    assert.equal(r.lint, 1);
  });

  it(".code-hygiene.json can switch each linter off, and its ignore list skips folders", needsLinters, () => {
    const off = runHygiene({ cwd: repo({ "scripts/a.sh": unusedVar, "Dockerfile": pipeDockerfile, ".code-hygiene.json": '{ "disable": ["shellcheck"] }\n' }), env: withLinters() });
    assert.deepEqual(lintNotes(off).map((n) => n.split(" [")[0]), ["lint: Dockerfile:2"]);
    const both = runHygiene({ cwd: repo({ "scripts/a.sh": unusedVar, "Dockerfile": pipeDockerfile, ".code-hygiene.json": '{ "disable": ["shellcheck", "hadolint"] }\n' }), env: withLinters() });
    assert.equal(both.lint, undefined);
    const skipped = runHygiene({ cwd: repo({ "vendor/a.sh": unusedVar, "scripts/b.sh": unusedVar, ".code-hygiene.json": '{ "ignore": ["vendor"] }\n' }), env: withLinters() });
    assert.deepEqual(lintNotes(skipped).map((n) => n.split(" [")[0]), ["lint: scripts/b.sh:3"]);
  });

  it("says a linter was not checked when its tool is missing or fails, only if the repo has its files", needsLinters, () => {
    const r = runHygiene({ cwd: repo({ "scripts/a.sh": unusedVar }), env: withLinters({ CODE_HYGIENE_SHELLCHECK: "", CODE_HYGIENE_HADOLINT: "" }) });
    assert.ok(r.notes.includes("shellcheck not checked: CODE_HYGIENE_SHELLCHECK is not set to an absolute path (the code-hygiene wrapper sets it)"), r.notes.join("\n"));
    assert.ok(!r.notes.some((n) => n.startsWith("hadolint")), r.notes.join("\n"));
    assert.equal(r.lint, undefined);
    const broken = runHygiene({ cwd: repo({ "Dockerfile": pipeDockerfile }), env: withLinters({ CODE_HYGIENE_HADOLINT: "/usr/bin/false" }) });
    assert.ok(broken.notes.some((n) => n.startsWith("hadolint not checked: ")), broken.notes.join("\n"));
  });

  const fakeShellcheck = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), "code-hygiene-fake-sc-"));
    const bin = join(dir, "shellcheck");
    writeFileSync(bin, `#!/bin/sh\n${body.replaceAll("$OUT", dir)}\n`);
    chmodSync(bin, 0o755);
    return { bin, dir };
  };
  const shellOnly = (bin: string, files: Record<string, string> = { "scripts/a.sh": unusedVar }) => runHygiene({ cwd: repo(files), env: { ...process.env, CODE_HYGIENE_SHELLCHECK: bin, CODE_HYGIENE_HADOLINT: "" } });
  const noComments = `echo '{"comments":[]}'`;

  it("refuses a relative tool path, so a linter is never looked up in the checked repo", () => {
    const r = shellOnly("shellcheck");
    assert.ok(r.notes.includes("shellcheck not checked: CODE_HYGIENE_SHELLCHECK is not set to an absolute path (the code-hygiene wrapper sets it)"), r.notes.join("\n"));
    assert.equal(r.lint, undefined);
  });

  it("accepts shellcheck exit 1 (issues found), and says it was not checked for any other exit, with its first and last error lines", () => {
    const found = shellOnly(fakeShellcheck(`echo '{"comments":[{"file":"scripts/a.sh","line":3,"code":2034,"level":"warning","message":"unused"}]}'; exit 1`).bin);
    assert.equal(found.lint, 1);
    const failed = shellOnly(fakeShellcheck("echo first >&2; echo middle >&2; echo last >&2; exit 3").bin);
    assert.ok(failed.notes.includes("shellcheck not checked: shellcheck exited with 3: first ... last"), failed.notes.join("\n"));
    assert.equal(failed.lint, undefined);
  });

  it("says it could not read a linter's output that is not JSON, and counts nothing", () => {
    const r = shellOnly(fakeShellcheck("echo 'not json'").bin);
    assert.ok(r.notes.some((n) => n.startsWith("shellcheck not checked: could not read shellcheck output: ")), r.notes.join("\n"));
    assert.equal(r.lint, undefined);
  });

  it("shows the first 10 lint issues in full mode and counts the rest", () => {
    const comments = Array.from({ length: 13 }, (_, i) => `{"file":"scripts/a.sh","line":${i + 1},"code":2034,"level":"warning","message":"m${i + 1}"}`).join(",");
    const r = shellOnly(fakeShellcheck(`echo '{"comments":[${comments}]}'`).bin);
    assert.equal(lintNotes(r).length, 10);
    assert.ok(r.notes.includes("and 3 more lint issues; --json lists all"), r.notes.join("\n"));
    assert.equal(r.details!.lint.length, 13);
  });

  it("drops indented external-sources and source-path lines from the repo's .shellcheckrc", () => {
    const fake = fakeShellcheck(`for a; do case "$a" in --rcfile=*) cp "\${a#--rcfile=}" "$OUT/rc";; esac; done\n${noComments}`);
    shellOnly(fake.bin, { "scripts/a.sh": unusedVar, ".shellcheckrc": "  external-sources=true\n\tsource-path=/\ndisable=SC2034\n" });
    assert.equal(readFileSync(join(fake.dir, "rc"), "utf8").trim(), "disable=SC2034");
  });

  it("runs shellcheck on at most 100 files at a time", () => {
    const fake = fakeShellcheck(`n=0; past=; for a; do [ -n "$past" ] && n=$((n+1)); [ "$a" = "--" ] && past=1; done; echo $n >> "$OUT/calls"\n${noComments}`);
    const files = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s/${i}.sh`, "#!/bin/sh\necho hi\n"]));
    shellOnly(fake.bin, files(100));
    assert.deepEqual(readFileSync(join(fake.dir, "calls"), "utf8").trim().split("\n"), ["100"]);
    writeFileSync(join(fake.dir, "calls"), "");
    shellOnly(fake.bin, files(101));
    assert.deepEqual(readFileSync(join(fake.dir, "calls"), "utf8").trim().split("\n"), ["100", "1"]);
  });

  it("reports the count in the verdict, --json and the run log", needsLinters, () => {
    const dir = repo({ "scripts/a.sh": unusedVar });
    const log = scratchLog();
    const env = { CODE_HYGIENE_SHELLCHECK: SHELLCHECK, CODE_HYGIENE_HADOLINT: HADOLINT, CODE_HYGIENE_LOG: log };
    const text = cliWith(env, dir);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout.trim().split("\n").at(-1)!, /^code-hygiene: pass \(0 findings; notes: .*1 lint issue\)$/);
    assert.equal(logLines(log)[0].lint, 1);
    assert.equal(JSON.parse(cliWith(env, dir, "--json").stdout).details.lint.length, 1);
  });
});
