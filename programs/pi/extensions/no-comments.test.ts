import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import register, { addedComments, applyEdits, decide } from "./no-comments.ts";

const added = (after: string, path: string, before = "") => addedComments(before, after, path);

test("a new // line in TypeScript is a comment", () => {
  assert.deepEqual(added("const a = 1;\n// explain a\n", "x.ts"), ["// explain a"]);
});

test("a trailing // after code is a comment", () => {
  assert.deepEqual(added("const a = 1; // explain\n", "x.ts"), ["// explain"]);
});

test("// inside a string is not a comment", () => {
  assert.deepEqual(added('const u = "http://x";\nconst v = \'a // b\';\n', "x.ts"), []);
});

test("each line of a /* */ block is a comment", () => {
  assert.deepEqual(added("/* one\n   two */\nconst a = 1;\n", "x.js"), ["/* one", "two */"]);
});

test("code after a closing */ on the same line is not part of the comment", () => {
  assert.deepEqual(added("/* a */ const b = 2;\n", "x.ts"), ["/* a */"]);
});

test("an escaped quote does not end a string", () => {
  assert.deepEqual(added('const s = "a \\" // b";\n', "x.ts"), []);
});

test("an apostrophe in JSX text does not hide the next line's comment", () => {
  assert.deepEqual(added("<p>Don't stop</p>\n// next\n", "x.tsx"), ["// next"]);
});

test("a line inside a template literal is not a comment", () => {
  assert.deepEqual(added("const s = `\n// not a comment\n`;\n", "x.ts"), []);
});

test("a backtick or quote inside a regex literal does not start a string", () => {
  assert.deepEqual(added("const r = /[$`~]/;\n// after\nconst q = /\"/;\n// later\n", "x.ts"), ["// after", "// later"]);
});

test("a regex after return is a regex", () => {
  assert.deepEqual(added("function f() { return /`/; }\n// after\n", "x.js"), ["// after"]);
});

test("division is not a regex", () => {
  assert.deepEqual(added("const a = b / c; // half\nconst d = e / f / g;\n", "x.ts"), ["// half"]);
});

test("a slash inside a regex character class does not end the regex", () => {
  assert.deepEqual(added("const r = /[/`]/; // x\n", "x.ts"), ["// x"]);
});

test("tool directives in // comments are allowed", () => {
  const text = [
    "//go:build linux",
    "// @ts-expect-error",
    "// eslint-disable-next-line no-console",
    "x() //nolint:errcheck",
    '/// <reference types="node" />',
    "// prettier-ignore",
  ].join("\n");
  assert.deepEqual(added(text, "x.ts"), []);
});

test("licence headers are allowed", () => {
  assert.deepEqual(added("// Copyright 2026 Mechanical Orchard\n// SPDX-License-Identifier: MIT\n", "x.go"), []);
  assert.deepEqual(added("# SPDX-License-Identifier: MIT\n", "x.py"), []);
});

test("a # line in Python is a comment", () => {
  assert.deepEqual(added("x = 1\n# why x\ny = 2  # why y\n", "a.py"), ["# why x", "# why y"]);
});

test("# inside a Python string or triple-quoted string is not a comment", () => {
  assert.deepEqual(added('s = "a # b"\nt = """\n# inside\n"""\n', "a.py"), []);
});

test("Python directives are allowed", () => {
  assert.deepEqual(added("import x  # type: ignore\nimport y  # noqa: F401\n# -*- coding: utf-8 -*-\n", "a.py"), []);
});

test("a shebang on the first line is allowed", () => {
  assert.deepEqual(added("#!/usr/bin/env bash\necho hi\n", "run.sh"), []);
});

test("$# and ${#a} in shell are not comments", () => {
  assert.deepEqual(added('echo $# ${#a[@]} a#b\n', "run.sh"), []);
});

test("a # line inside a shell heredoc is not a comment", () => {
  assert.deepEqual(added("cat <<'EOF' > f\n# data\nEOF\n# real\n", "run.sh"), ["# real"]);
});

test("shellcheck directives are allowed", () => {
  assert.deepEqual(added("# shellcheck disable=SC2086\necho $x\n", "run.sh"), []);
});

test("a # line inside a YAML block scalar is not a comment", () => {
  const text = "run: |\n  # shell line\n  echo hi\n# real\nkey: v # trailing\n";
  assert.deepEqual(added(text, "ci.yml"), ["# real", "# trailing"]);
});

test("a pinned action's version comment is allowed", () => {
  assert.deepEqual(added("- uses: actions/checkout@3d3c42e5aac5 # v6 (2026-05-04)\n- uses: a/b@0057852b # v4.1.0\n", "ci.yml"), []);
});

test("drizzle's statement-breakpoint marker is allowed", () => {
  assert.deepEqual(added("ALTER TABLE a ADD COLUMN b text;--> statement-breakpoint\n", "0001.sql"), []);
});

test("the YAML language server line is allowed", () => {
  assert.deepEqual(added("# yaml-language-server: $schema=x.json\na: 1\n", "x.yaml"), []);
});

test("Nix # and /* */ comments are found, '' strings are not", () => {
  const text = "{\n  # why\n  a = ''\n    # in string\n  '';\n  /* old */\n}\n";
  assert.deepEqual(added(text, "home.nix"), ["# why", "/* old */"]);
});

test("a -- line in SQL is a comment", () => {
  assert.deepEqual(added("select 1; -- why\n", "q.sql"), ["-- why"]);
});

test("CSS has block comments only", () => {
  assert.deepEqual(added("a { b: url(http://x); }\n/* c */\n", "s.css"), ["/* c */"]);
});

test("a Dockerfile uses # comments, and the syntax line is allowed", () => {
  assert.deepEqual(added("# syntax=docker/dockerfile:1\n# why\nFROM x\n", "Dockerfile"), ["# why"]);
});

test("Markdown and unknown file types are not checked", () => {
  assert.deepEqual(added("# Heading\n", "README.md"), []);
  assert.deepEqual(added("# x\n", "notes.weird"), []);
});

test("deleting a comment adds nothing", () => {
  assert.deepEqual(added("a = 1\n", "a.py", "# old\na = 1\n"), []);
});

test("a comment that was already there is not new", () => {
  assert.deepEqual(added("# old\na = 2\n", "a.py", "# old\na = 1\n"), []);
});

test("a reworded comment is new", () => {
  assert.deepEqual(added("# new words\na = 1\n", "a.py", "# old words\na = 1\n"), ["# new words"]);
});

test("a second copy of an existing comment is new", () => {
  assert.deepEqual(added("# same\n# same\n", "a.py", "# same\n"), ["# same"]);
});

test("applyEdits applies each edit to the original text", () => {
  assert.equal(applyEdits("a b c", [{ oldText: "a", newText: "x" }, { oldText: "c", newText: "z" }]), "x b z");
});

test("applyEdits gives undefined when an oldText is missing", () => {
  assert.equal(applyEdits("a b c", [{ oldText: "q", newText: "x" }]), undefined);
});

function scratch(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "no-comments-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test("decide blocks a write that adds a comment, and names the file and the line", () => {
  const cwd = scratch({});
  const result = decide("write", { path: "new.ts", content: "// why\nexport const a = 1;\n" }, cwd);
  assert.equal(result?.block, true);
  assert.match(result!.reason, /new\.ts/);
  assert.match(result!.reason, /\/\/ why/);
  assert.match(result!.reason, /1 comment line/);
});

test("decide compares a write with the file already on disk", () => {
  const cwd = scratch({ "a.py": "# old\na = 1\n" });
  assert.equal(decide("write", { path: "a.py", content: "a = 2\n" }, cwd), undefined);
});

test("decide blocks an edit that adds a comment", () => {
  const cwd = scratch({ "a.ts": "const a = 1;\n" });
  const result = decide("edit", { path: "a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 1; // one" }] }, cwd);
  assert.equal(result?.block, true);
});

test("decide accepts the older single-edit shape", () => {
  const cwd = scratch({ "a.ts": "const a = 1;\n" });
  const result = decide("edit", { path: "a.ts", oldText: "const a = 1;", newText: "// one\nconst a = 1;" }, cwd);
  assert.equal(result?.block, true);
});

test("decide lets an edit through when it removes a comment", () => {
  const cwd = scratch({ "a.ts": "// old\nconst a = 1;\n" });
  assert.equal(decide("edit", { path: "a.ts", edits: [{ oldText: "// old\n", newText: "" }] }, cwd), undefined);
});

test("decide ignores other tools", () => {
  assert.equal(decide("bash", { command: "echo '// x' > a.ts" }, "/tmp"), undefined);
});

test("decide lists at most five lines and says how many more", () => {
  const cwd = scratch({});
  const content = Array.from({ length: 7 }, (_, i) => `# c${i}`).join("\n");
  const result = decide("write", { path: "a.py", content }, cwd);
  assert.match(result!.reason, /7 comment lines/);
  assert.match(result!.reason, /# c4/);
  assert.doesNotMatch(result!.reason, /# c5/);
  assert.match(result!.reason, /2 more/);
});

test("the extension registers a tool_call handler that blocks", async () => {
  const handlers: Record<string, Function> = {};
  register({ on: (name: string, fn: Function) => (handlers[name] = fn) });
  const cwd = scratch({});
  const result = await handlers.tool_call({ toolName: "write", input: { path: "b.ts", content: "// x\n" } }, { cwd });
  assert.equal(result?.block, true);
});

test("PI_NO_COMMENTS=0 turns the extension off", () => {
  const handlers: Record<string, Function> = {};
  process.env.PI_NO_COMMENTS = "0";
  try {
    register({ on: (name: string, fn: Function) => (handlers[name] = fn) });
  } finally {
    delete process.env.PI_NO_COMMENTS;
  }
  assert.equal(handlers.tool_call, undefined);
});
