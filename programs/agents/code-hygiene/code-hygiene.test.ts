import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { addedLines, runHygiene } from "./code-hygiene.ts";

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
    assert.equal(r.notes.length, 1);
    assert.match(r.notes[0] ?? "", /1 copy/);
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
