import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
  const base = commit(repo, { "src/a.ts": "export const a = 1;\n", "src/gone.ts": "export const g = 1;\n", "ledger/x.md": "old ledger\n", "notes/keep.md": "keep\n" }, "base");
  git(repo, "rm", "-q", "src/gone.ts");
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

function freshRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mrc-")));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  const change = join(root, "change.md");
  writeFileSync(change, "# A change\n");
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  return { root, repo, change, tmp };
}

function runCopy(f: { root: string; repo: string; change: string; tmp?: string }, base: string, head: string, extra: string[] = []) {
  return spawnSync("bash", [script, f.repo, base, head, f.change, ...extra], {
    encoding: "utf8",
    env: { ...process.env, MEM_HOME: join(f.root, "no-memory"), ...(f.tmp ? { TMPDIR: f.tmp } : {}) },
  });
}

function gitlinkCommit(repo: string, mode: string, path: string, sha: string) {
  git(repo, "update-index", "--add", "--cacheinfo", `${mode},${sha},${path}`);
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", path);
  return git(repo, "rev-parse", "HEAD");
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
  assert.equal(existsSync(join(out, "tree/src/gone.ts")), false);
  assert.equal(git(join(out, "tree"), "status", "--porcelain", "--ignored"), "");
  assert.match(git(join(out, "tree"), "diff", "--stat", "pr-base", "pr-head"), /3 files changed/);
  assert.match(git(join(out, "tree"), "diff", "--stat", "pr-base", "pr-head", "--", "src"), /3 files changed/);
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

test("a clone of the memory repo, found by its content, also leaves out the memory folders", () => {
  const f = fixture();
  writeFileSync(join(f.repo, "ASKS.md"), "asks\n");
  const head = commit(f.repo, { "src/c.ts": "c\n" }, "asks");
  const out = makeCopy({ ...f, head });
  assert.equal(existsSync(join(out, "tree/ledger")), false);
  assert.equal(existsSync(join(out, "tree/ASKS.md")), false);
  assert.doesNotMatch(readFileSync(join(out, "change.diff"), "utf8"), /ledger|asks/);
});

test("the tree is head exactly, whatever .gitattributes and .gitignore say", () => {
  const f = fixture();
  const head = commit(
    f.repo,
    { ".gitattributes": "tests/ export-ignore\nv.txt export-subst\n", ".gitignore": "*.log\n", "tests/t.test.ts": "t\n", "v.txt": "ver $Format:%H %D$\n" },
    "attributes",
  );
  writeFileSync(join(f.repo, "tracked.log"), "kept\n");
  git(f.repo, "add", "-f", "tracked.log");
  const head2 = commit(f.repo, {}, "tracked log");
  const out = makeCopy({ ...f, head: head2 });
  assert.equal(readFileSync(join(out, "tree/tests/t.test.ts"), "utf8"), "t\n");
  assert.equal(readFileSync(join(out, "tree/v.txt"), "utf8"), "ver $Format:%H %D$\n");
  assert.equal(readFileSync(join(out, "tree/tracked.log"), "utf8"), "kept\n");
  assert.match(git(join(out, "tree"), "ls-tree", "-r", "--name-only", "pr-head"), /^tracked\.log$/m);
  assert.notEqual(head, head2);
});

test("a base that already contains head is refused, not reviewed as empty", () => {
  const f = fixture();
  const r = spawnSync("bash", [script, f.repo, "main", f.head, f.change], { encoding: "utf8", env: { ...process.env, MEM_HOME: join(f.root, "no-memory") } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /base already contains head/);
});

test("extra excluded paths are left out of the tree and the diff", () => {
  const f = fixture();
  writeFileSync(join(f.repo, "notes/new.md"), "new note\n");
  const head = commit(f.repo, {}, "note");
  const out = makeCopy({ ...f, head }, {}, ["notes"]);
  assert.equal(existsSync(join(out, "tree/notes")), false);
  assert.equal(existsSync(join(out, "tree/src/a.ts")), true);
  assert.doesNotMatch(readFileSync(join(out, "change.diff"), "utf8"), /notes/);
});

test("the copy is made outside the shared trees", () => {
  const out = makeCopy(fixture());
  assert.ok(!out.startsWith(join(process.env.HOME!, "src")));
  assert.ok(!out.startsWith(join(process.env.HOME!, ".pi")));
});

for (const shared of ["src/x", ".pi/x", "memory/x", "SRC/x"]) {
  test(`a temp folder inside ${shared.split("/")[0]} is refused and nothing is left there`, () => {
    const f = fixture();
    const home = join(f.root, "home");
    const tmp = join(home, shared);
    mkdirSync(join(home, shared.toLowerCase()), { recursive: true });
    const r = spawnSync("bash", [script, f.repo, f.base, f.head, f.change], { encoding: "utf8", env: { ...process.env, HOME: home, TMPDIR: tmp, MEM_HOME: join(home, "memory") } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing review folder inside a shared tree/);
    assert.deepEqual(readdirSync(join(home, shared.toLowerCase())), []);
  });
}

test("stdout holds only the folder, whatever the file names print", () => {
  const f = freshRepo();
  const base = commit(f.repo, { "-v": "v\n", "x\n/Users/x/src/workspace": "n\n", "old/deep/o.txt": "o\n", "a": "a\n" }, "base");
  git(f.repo, "rm", "-q", "--", "-v", "x\n/Users/x/src/workspace", "old/deep/o.txt");
  const head = commit(f.repo, { a: "a2\n" }, "head");
  const r = runCopy(f, base, head);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\/[^\n]*saturation-review\.[A-Za-z0-9]{6}\n$/);
  const tree = join(r.stdout.trim(), "tree");
  assert.equal(git(tree, "ls-tree", "-r", "--name-only", "pr-head"), "a");
  assert.deepEqual(readdirSync(tree).sort(), [".git", "a"]);
});

test("a change that is empty once memory folders are left out is refused, and no folder is made", () => {
  const f = freshRepo();
  const base = commit(f.repo, { "src/a.ts": "a\n", "ledger/x.md": "x\n" }, "base");
  const head = commit(f.repo, { "ledger/x.md": "y\n" }, "head");
  const r = runCopy(f, base, head);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the change is empty once .*ledger/);
  assert.deepEqual(readdirSync(f.tmp), []);
});

test("an empty root commit as base and a head that deletes every file both work", () => {
  const f = freshRepo();
  git(f.repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "root");
  const root = git(f.repo, "rev-parse", "HEAD");
  const added = commit(f.repo, { a: "a\n" }, "add");
  const r1 = runCopy(f, root, added);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(git(join(r1.stdout.trim(), "tree"), "ls-tree", "-r", "--name-only", "pr-head"), "a");
  git(f.repo, "rm", "-q", "a");
  git(f.repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "gone");
  const r2 = runCopy(f, added, git(f.repo, "rev-parse", "HEAD"));
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(git(join(r2.stdout.trim(), "tree"), "ls-tree", "-r", "--name-only", "pr-head"), "");
});

test("a submodule entry is refused, not silently dropped", () => {
  const f = freshRepo();
  const base = commit(f.repo, { a: "a\n" }, "base");
  const head = gitlinkCommit(f.repo, "160000", "sub", base);
  const r = runCopy(f, base, head);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /submodule entry/);
});

test("paths that differ only in letter case are refused", () => {
  const f = freshRepo();
  const base = commit(f.repo, { a: "a\n" }, "base");
  const blob = execFileSync("git", ["-C", f.repo, "hash-object", "-w", "--stdin"], { input: "r\n", encoding: "utf8" }).trim();
  git(f.repo, "update-index", "--add", "--cacheinfo", `100644,${blob},README`);
  const head = gitlinkCommit(f.repo, "100644", "readme", blob);
  const r = runCopy(f, base, head);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the copy of head \([0-9a-f]+\) differs from the commit: these paths \(two spaces between names\) differ only in letter case/);
  assert.match(r.stderr, /^README  readme$/m);
  assert.match(r.stderr, /pass one name of each clashing group as an excluded path, exactly as printed above/);
  const again = runCopy(f, base, head, ["readme"]);
  assert.equal(again.status, 0, again.stderr);
});

for (const [what, first, second, line] of [
  ["folders that differ only in letter case", "Dir/a", "dir/b", "Dir  dir"],
  ["names that fold together but not by lower case", "\u00df", "SS", "SS  \u00df"],
  ["final and medial sigma", "\u03c3", "\u03c2", "\u03c2  \u03c3"],
] as const) {
  test(`${what} are listed as a clash, and the printed name works as an excluded path`, () => {
    const f = freshRepo();
    const base = commit(f.repo, { a: "a\n" }, "base");
    const blob = execFileSync("git", ["-C", f.repo, "hash-object", "-w", "--stdin"], { input: "c\n", encoding: "utf8" }).trim();
    git(f.repo, "update-index", "--add", "--cacheinfo", `100644,${blob},${first}`);
    const head = gitlinkCommit(f.repo, "100644", second, blob);
    const r = runCopy(f, base, head);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.split("\n").includes(line), r.stderr);
    assert.doesNotMatch(r.stderr, /does not recognise/);
    const again = runCopy(f, base, head, [line.split("  ")[0]]);
    assert.equal(again.status, 0, again.stderr);
  });
}

test("paths that differ only in Unicode form are listed as written, and the printed name works as an excluded path", () => {
  const f = freshRepo();
  const base = commit(f.repo, { a: "a\n" }, "base");
  const blob = execFileSync("git", ["-C", f.repo, "hash-object", "-w", "--stdin"], { input: "c\n", encoding: "utf8" }).trim();
  const nfc = "docs/caf\u00e9.md";
  const nfd = "docs/cafe\u0301.md";
  git(f.repo, "config", "core.precomposeunicode", "false");
  git(f.repo, "update-index", "--add", "--cacheinfo", `100644,${blob},${nfc}`);
  const head = gitlinkCommit(f.repo, "100644", nfd, blob);
  assert.equal(git(f.repo, "ls-tree", "-r", "--name-only", "-z", head).split("\0").filter((p) => p.startsWith("docs/")).length, 2);
  const r = runCopy(f, base, head);
  assert.equal(r.status, 1);
  const line = r.stderr.split("\n").find((l) => l.startsWith("docs/"))!;
  assert.deepEqual(line.split("  ").sort(), [nfd, nfc].sort());
  const again = runCopy(f, base, head, [line.split("  ")[0]]);
  assert.equal(again.status, 0, again.stderr);
});

test("a temp folder with a part the loop refuses, outside home, is refused", () => {
  const f = fixture();
  const tmp = join(f.root, "opt", "Src", "T");
  mkdirSync(tmp, { recursive: true });
  const r = spawnSync("bash", [script, f.repo, f.base, f.head, f.change], { encoding: "utf8", env: { ...process.env, TMPDIR: tmp } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /has a part named src, \.pi, memory or \.worktrees/);
  assert.deepEqual(readdirSync(tmp), []);
});

test("a shallow clone whose base is cut off is told to fetch more history", () => {
  const f = fixture();
  const clone = join(f.root, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${f.repo}`, clone]);
  execFileSync("git", ["-C", clone, "fetch", "-q", "--depth", "1", "origin", f.base]);
  const r = spawnSync("bash", [script, clone, f.base, "HEAD", f.change], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /share no history in this shallow clone: fetch more history/);
});

test("the source repo's config, attributes and hooks change neither the copy nor the diff", () => {
  const f = freshRepo();
  const base = commit(f.repo, { "src/a.ts": "a\n" }, "base");
  const head = commit(f.repo, { "src/a.ts": "b\n", ".gitattributes": "* filter=evil\n" }, "head");
  for (const [k, v] of [["color.ui", "always"], ["diff.noprefix", "true"], ["diff.external", "/usr/bin/false"], ["core.autocrlf", "true"], ["filter.evil.smudge", "echo SMUDGED"], ["submodule.recurse", "true"]]) git(f.repo, "config", k, v);
  const marker = join(f.root, "hook-ran");
  writeFileSync(join(f.repo, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  const r = runCopy(f, base, head);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim();
  assert.equal(readFileSync(join(out, "tree/src/a.ts"), "utf8"), "b\n");
  assert.match(readFileSync(join(out, "change.diff"), "utf8"), /^diff --git a\/\.gitattributes b\/\.gitattributes$/m);
  assert.doesNotMatch(readFileSync(join(out, "change.diff"), "utf8"), /\x1b/);
  assert.equal(existsSync(marker), false);
});

test("a base and head with no shared history are refused with a message", () => {
  const f = freshRepo();
  const base = commit(f.repo, { a: "a\n" }, "base");
  git(f.repo, "checkout", "-q", "--orphan", "other");
  const head = commit(f.repo, { b: "b\n" }, "orphan");
  const r = runCopy(f, base, head);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /share no history/);
});

function blobOf(cwd: string, rev: string, path: string) {
  return git(cwd, "rev-parse", `${rev}:${path}`);
}

function headWithBlobs(f: ReturnType<typeof freshRepo>, files: Record<string, string>) {
  const base = commit(f.repo, { keep: "k\n" }, "base");
  for (const [path, text] of Object.entries(files)) {
    const blob = execFileSync("git", ["-C", f.repo, "hash-object", "-w", "--stdin"], { input: text, encoding: "utf8" }).trim();
    git(f.repo, "-c", "core.precomposeunicode=false", "update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
  }
  git(f.repo, "-c", "core.precomposeunicode=false", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "head");
  assert.equal(git(f.repo, "-c", "core.quotepath=false", "ls-tree", "--name-only", "HEAD").split("\n").length, Object.keys(files).length + 1);
  return { base, head: git(f.repo, "rev-parse", "HEAD") };
}

test("head's own .gitattributes rewrite neither the copy's commits nor the diffs", () => {
  const f = freshRepo();
  const { base, head } = headWithBlobs(f, { ".gitattributes": "* text\nid.txt ident\n*.js -diff\n", "crlf.txt": "a\r\nb\r\n", "id.txt": "$Id: deadbeef $\n", "a.js": "a=evil()\n" });
  const r = runCopy(f, base, head);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim();
  const tree = join(out, "tree");
  for (const path of ["crlf.txt", "id.txt", "a.js", ".gitattributes"]) assert.equal(blobOf(tree, "pr-head", path), blobOf(f.repo, head, path), path);
  assert.match(readFileSync(join(out, "change.diff"), "utf8"), /^\+a=evil\(\)$/m);
  assert.match(git(tree, "diff", "pr-base", "pr-head", "--", "a.js"), /^\+a=evil\(\)$/m);
});

test("the source repo's info/attributes, filters and index settings reach neither the copy nor the source's .git", () => {
  const f = freshRepo();
  const base = commit(f.repo, { "a.ts": "a\n" }, "base");
  const head = commit(f.repo, { "a.ts": "b\n" }, "head");
  writeFileSync(join(f.repo, ".git/info/attributes"), "* filter=evil\n*.ts -diff\n");
  git(f.repo, "config", "filter.evil.smudge", "echo SMUDGED");
  git(f.repo, "config", "core.splitIndex", "true");
  const before = execFileSync("find", [join(f.repo, ".git")], { encoding: "utf8" });
  const r = runCopy(f, base, head);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(r.stdout.trim(), "tree/a.ts"), "utf8"), "b\n");
  assert.match(readFileSync(join(r.stdout.trim(), "change.diff"), "utf8"), /^\+b$/m);
  assert.equal(execFileSync("find", [join(f.repo, ".git")], { encoding: "utf8" }), before);
});

test("git config and templates from the caller's environment do not reach the copy", () => {
  const f = freshRepo();
  const base = commit(f.repo, { "a.ts": "a\n" }, "base");
  const head = commit(f.repo, { "a.ts": "b\n", ".gitattributes": "* filter=x\n" }, "head");
  const template = join(f.root, "template");
  mkdirSync(join(template, "hooks"), { recursive: true });
  const marker = join(f.root, "template-hook-ran");
  writeFileSync(join(template, "hooks/post-commit"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  const r = spawnSync("bash", [script, f.repo, base, head, f.change], {
    encoding: "utf8",
    env: { ...process.env, MEM_HOME: join(f.root, "no-memory"), TMPDIR: f.tmp, GIT_TEMPLATE_DIR: template, GIT_CONFIG_PARAMETERS: "'filter.x.smudge'='echo INJECTED' 'core.autocrlf'='true'" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(r.stdout.trim(), "tree/a.ts"), "utf8"), "b\n");
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(r.stdout.trim(), "tree/.git/hooks")), false);
});

for (const [name, files] of [
  ["folders", { "Dir/a": "a\n", "dir/b": "b\n" }],
  ["a file and a folder", { Foo: "a\n", "foo/bar": "b\n" }],
  ["non-ASCII letters", { "\u00c4.txt": "safe\n", "\u00e4.txt": "evil\n" }],
  ["Unicode forms", { "caf\u00e9": "nfc\n", "cafe\u0301": "nfd\n" }],
] as const) {
  test(`${name} that clash on a macOS folder are refused, not dropped`, () => {
    const f = freshRepo();
    const { base, head } = headWithBlobs(f, files);
    const r = runCopy(f, base, head);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /differs from the commit/);
  });
}

test("a misspelled excluded path and a folder that is not a repo are refused with a message", () => {
  const f = freshRepo();
  const base = commit(f.repo, { a: "a\n" }, "base");
  const head = commit(f.repo, { a: "b\n" }, "head");
  const r1 = runCopy(f, base, head, ["secrets-typo"]);
  assert.equal(r1.status, 1);
  assert.match(r1.stderr, /excluded path secrets-typo matches nothing/);
  const r2 = runCopy({ ...f, repo: f.tmp }, base, head);
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /is not a git repository/);
});

test("each copy has its own random read token", () => {
  const f = freshRepo();
  const base = commit(f.repo, { a: "a\n" }, "base");
  const head = commit(f.repo, { a: "b\n" }, "head");
  const tokens = [runCopy(f, base, head), runCopy(f, base, head)].map((r) => readFileSync(join(r.stdout.trim(), "READ-TOKEN"), "utf8"));
  for (const token of tokens) assert.match(token, /^[0-9a-f]{16}$/);
  assert.notEqual(tokens[0], tokens[1]);
});

test("a file named in the decomposed Unicode form is copied under that exact name", () => {
  const f = freshRepo();
  const { base, head } = headWithBlobs(f, { "cafe\u0301.txt": "nfd\n" });
  const r = runCopy(f, base, head);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(join(r.stdout.trim(), "tree"), "rev-parse", "pr-head^{tree}"), git(f.repo, "rev-parse", `${head}^{tree}`));
});
