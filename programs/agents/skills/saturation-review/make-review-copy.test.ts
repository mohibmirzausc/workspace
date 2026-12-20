import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "make-review-copy.sh");
const CANARY = "CANARY-LATER-FIX-7f3a";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
}

function commit(repo: string, files: Record<string, string>, message: string) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function fixture(memoryHome?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mrc-")));
  const repo = memoryHome ?? join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  const base = commit(repo, { "src/a.ts": "export const a = 1;\n", "ledger/x.md": "old ledger\n", "notes/keep.md": "keep\n" }, "base");
  const head = commit(repo, { "src/a.ts": "export const a = 2;\n", "src/b.ts": "export const b = 1;\n", "ledger/x.md": "pr ledger\n" }, "head");
  commit(repo, { "src/a.ts": `export const a = 3; // ${CANARY}\n`, "FIX.md": CANARY }, `fix: ${CANARY}`);
  const change = join(root, "change.md");
  writeFileSync(change, "# Change a to 2\n");
  return { root, repo, base, head, change };
}

function makeCopy(f: ReturnType<typeof fixture>, env: Record<string, string> = {}, extra: string[] = []) {
  const r = spawnSync("bash", [script, f.repo, f.base, f.head, f.change, ...extra], { encoding: "utf8", env: { ...process.env, MEM_HOME: join(f.root, "no-memory"), ...env } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function everything(dir: string) {
  return execFileSync("bash", ["-c", 'cd "$1" && git -C tree log --all -p --format=%B; git -C tree reflog; find . -type f -not -path "./tree/.git/objects/*" -print0 | xargs -0 cat; git -C tree cat-file --batch-all-objects --batch', "_", dir], { encoding: "utf8", maxBuffer: 64 << 20 });
}

test("the copy holds head's files and only the base and head commits", () => {
  const f = fixture();
  const out = makeCopy(f);
  assert.equal(readFileSync(join(out, "tree/src/a.ts"), "utf8"), "export const a = 2;\n");
  assert.equal(readFileSync(join(out, "tree/src/b.ts"), "utf8"), "export const b = 1;\n");
  assert.equal(git(join(out, "tree"), "rev-list", "--all", "--count"), "2");
  assert.deepEqual(git(join(out, "tree"), "tag").split("\n"), ["pr-base", "pr-head"]);
  assert.match(git(join(out, "tree"), "diff", "--stat", "pr-base", "pr-head"), /3 files changed/);
  assert.equal(readFileSync(join(out, "CHANGE.md"), "utf8"), "# Change a to 2\n");
  assert.match(readFileSync(join(out, "change.diff"), "utf8"), /^\+export const a = 2;$/m);
});

test("nothing from a commit after head reaches the copy", () => {
  const f = fixture();
  const out = makeCopy(f);
  assert.doesNotMatch(everything(out), new RegExp(CANARY));
  assert.equal(existsSync(join(out, "tree/FIX.md")), false);
});

test("a copy of the memory repo leaves out the memory folders", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mrc-mem-")));
  const memory = join(root, "memory");
  const f = fixture(memory);
  const out = makeCopy(f, { MEM_HOME: memory });
  assert.equal(existsSync(join(out, "tree/ledger")), false);
  assert.equal(existsSync(join(out, "tree/notes/keep.md")), true);
  assert.doesNotMatch(everything(out), /ledger/);
});

test("extra excluded paths are left out of the tree and the diff", () => {
  const f = fixture();
  const out = makeCopy(f, {}, ["ledger"]);
  assert.equal(existsSync(join(out, "tree/ledger")), false);
  assert.doesNotMatch(readFileSync(join(out, "change.diff"), "utf8"), /ledger/);
});

test("the copy is made outside the shared trees", () => {
  const out = makeCopy(fixture());
  assert.ok(!out.startsWith(join(process.env.HOME!, "src")));
  assert.ok(!out.startsWith(join(process.env.HOME!, ".pi")));
});

for (const shared of ["src/x", ".pi/x", "memory/x"]) {
  test(`a temp folder inside ${shared.split("/")[0]} is refused`, () => {
    const f = fixture();
    const home = join(f.root, "home");
    const tmp = join(home, shared);
    mkdirSync(tmp, { recursive: true });
    const r = spawnSync("bash", [script, f.repo, f.base, f.head, f.change], { encoding: "utf8", env: { ...process.env, HOME: home, TMPDIR: tmp, MEM_HOME: join(home, "memory") } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing review folder inside a shared tree/);
  });
}
