import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import register, { addedComments, applyEdits, commentLines, decide } from "./no-comments.ts";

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

test("a directive word inside prose does not make the comment a directive", () => {
  const text = "// we avoid @ts-ignore here\n// the Copyright holder asked\n// pragmatic: see pragma\n// nolint means we skip it\n";
  assert.equal(added(text, "a.go").length, 4);
});

test("a comment that starts with a number is not a version pin", () => {
  assert.deepEqual(added("# 3 retries because the API is flaky\nx = 1\n", "a.py"), ["# 3 retries because the API is flaky"]);
  assert.deepEqual(added("a: 1 # 10 seconds is the SLA\n", "a.yml"), ["# 10 seconds is the SLA"]);
});

test("a directive and a prose comment on one line: the prose is still flagged", () => {
  assert.deepEqual(added("/* why */ foo(); // eslint-disable-line\n", "a.ts"), ["/* why */"]);
});

test("more tool-read lines are allowed", () => {
  assert.deepEqual(added("#!/usr/bin/env nix-shell\n#! nix-shell -i bash -p jq\necho\n", "a.sh"), []);
  assert.deepEqual(added("image: x:1 # renovate: datasource=docker\n# yamllint disable-line rule:line-length\n", "a.yaml"), []);
  assert.deepEqual(added("# hadolint ignore=DL3008\nRUN x\n", "Dockerfile"), []);
  assert.deepEqual(added("x # rubocop:disable Style/Foo\n", "a.rb"), []);
  assert.deepEqual(added("import a  # isort: skip\n# flake8: noqa\n", "a.py"), []);
  assert.deepEqual(added("//lint:ignore SA1019 x\n//export Foo\n// #cgo LDFLAGS: -lm\nx() // NOLINT\n// NOLINTNEXTLINE\n", "a.go"), []);
  assert.deepEqual(added("/* eslint-env node */\n/* global foo */\nconst a = /*#__PURE__*/ f();\nimport(/* webpackChunkName: \"x\" */ \"y\");\nimport(/* @vite-ignore */ u);\n// @vitest-environment jsdom\n// #region setup\n// #endregion\n", "a.ts"), []);
  assert.deepEqual(added("{-# LANGUAGE GADTs #-}\nmodule M where\n", "M.hs"), []);
});

test("a JSX closing tag does not start a regex", () => {
  assert.deepEqual(added("return <li>a</li>; // why\n", "x.tsx"), ["// why"]);
  assert.deepEqual(added("const e = <Foo>x</Foo>;\n// next\n", "x.tsx"), ["// next"]);
});

test("a URL in JSX text is not a comment", () => {
  assert.deepEqual(added("const a = <p>http://localhost:3000</p>;\n", "a.tsx"), []);
});

test("SCSS and Less have // comments, but not inside url()", () => {
  assert.deepEqual(added("a { color: red; }\n// note\n", "a.scss"), ["// note"]);
  assert.deepEqual(added("// note\n", "a.less"), ["// note"]);
  assert.deepEqual(added("a { b: url(http://x/y.png); c: url(//cdn/z.png); }\n", "a.scss"), []);
});

test("triple-quoted text blocks are strings in Java, Kotlin and Swift", () => {
  assert.deepEqual(added('String s = """\n    // not comment\n    http://x\n    """;\n// real\n', "A.java"), ["// real"]);
  assert.deepEqual(added('val s = """\n  // sql\n"""\n', "A.kt"), []);
  assert.deepEqual(added('let s = """\n// x\n"""\n', "a.swift"), []);
});

test("Rust lifetimes are not char literals", () => {
  assert.deepEqual(added('static X: &\'static str = "a"; // real\n', "a.rs"), ["// real"]);
  assert.deepEqual(added("struct S<'a> { // real\n  x: &'a str,\n}\n", "a.rs"), ["// real"]);
  assert.deepEqual(added("let c = '/'; let d = '\\''; // real\n", "a.rs"), ["// real"]);
});

test("C++ digit separators do not open a string", () => {
  assert.deepEqual(added("int n = 1'000'000; // real\n", "a.cpp"), ["// real"]);
});

test("Nix escapes inside '' strings do not close the string", () => {
  assert.deepEqual(added("x = ''\n  echo ''${y}  # in\n'';\n# real\n", "a.nix"), ["# real"]);
  assert.deepEqual(added("x = ''\n  a '''b # in\n'';\n# real\n", "a.nix"), ["# real"]);
});

test("here-strings and arithmetic shifts are not heredocs", () => {
  assert.deepEqual(added("cat <<< hello\n# real\n", "a.sh"), ["# real"]);
  assert.deepEqual(added("n=$(( 1 << width ))\n# real\n", "a.sh"), ["# real"]);
});

test("a backslash-quoted heredoc is a heredoc", () => {
  assert.deepEqual(added("cat <<\\EOF\n# body\nEOF\n", "a.sh"), []);
});

test("Ruby and Perl heredoc bodies are not comments", () => {
  assert.deepEqual(added("x = <<~EOS\n  # heading\nEOS\n# real\n", "a.rb"), ["# real"]);
  assert.deepEqual(added("print <<EOT;\n# body\nEOT\n", "a.pl"), []);
});

test("Terraform heredocs are not comments", () => {
  assert.deepEqual(added('a = <<-EOT\n  # body\n  EOT\n# real\n', "main.tf"), ["# real"]);
});

test("YAML: a block scalar under a list item ends at the key's indent", () => {
  assert.deepEqual(added("steps:\n- run: |\n    echo\n  # real\n  name: x\n", "w.yml"), ["# real"]);
});

test("YAML: an apostrophe inside a plain value does not hide a trailing comment", () => {
  assert.deepEqual(added("title: it's ok # note\nb: 'quoted # not'\n", "a.yaml"), ["# note"]);
});

test("Haskell: {- -} comments, primes in names, and the --> operator", () => {
  assert.deepEqual(added("{- note -}\nf = 1\n", "a.hs"), ["{- note -}"]);
  assert.deepEqual(added("g = foldl' f 0 xs -- note\n", "a.hs"), ["-- note"]);
  assert.deepEqual(added("a --> b = 1\n", "a.hs"), []);
});

test("Lua: --[[ ]] block comments, and escaped quotes in strings", () => {
  assert.deepEqual(added("--[[ one\ntwo ]]\nx = 1\n", "a.lua"), ["--[[ one", "two ]]"]);
  assert.deepEqual(added('print("\\"") -- note\n', "a.lua"), ["-- note"]);
});

test("TOML and HTML comments are found", () => {
  assert.deepEqual(added('a = "# not"\n# real\n', "a.toml"), ["# real"]);
  assert.deepEqual(added("<p>x</p>\n<!-- real -->\n", "a.html"), ["<!-- real -->"]);
});

test("a script with no extension is checked by its shebang", () => {
  assert.deepEqual(added("#!/bin/sh\n# why\nls\n", "bin/run"), ["# why"]);
  assert.deepEqual(added("#!/usr/bin/env python3\n# why\n", "tool"), ["# why"]);
  assert.deepEqual(added("no shebang\n# x\n", "notes"), []);
});

test("CRLF files: a multi-line edit written with LF is still checked", () => {
  const cwd = scratch({ "crlf.ts": "a();\r\nb();\r\n" });
  const result = decide("edit", { path: "crlf.ts", edits: [{ oldText: "a();\nb();", newText: "a();\n// new\nb();" }] }, cwd);
  assert.equal(result?.block, true);
});

test("a BOM at the start of the file does not hide a comment", () => {
  const cwd = scratch({ "b.ts": "\uFEFFconst a = 1;\n" });
  const result = decide("edit", { path: "b.ts", edits: [{ oldText: "const a = 1;", newText: "// x\nconst a = 1;" }] }, cwd);
  assert.equal(result?.block, true);
});

test("an edit Pi matches only fuzzily (trailing spaces) is still checked", () => {
  const cwd = scratch({ "t.ts": "const a = 1;   \nconst b = 2;\n" });
  const result = decide("edit", { path: "t.ts", edits: [{ oldText: "const a = 1;\nconst b = 2;", newText: "const a = 1;\n// x\nconst b = 2;" }] }, cwd);
  assert.equal(result?.block, true);
});

test("an edit whose oldText is nowhere in the file is left to Pi", () => {
  const cwd = scratch({ "m.ts": "const a = 1;\n" });
  assert.equal(decide("edit", { path: "m.ts", edits: [{ oldText: "missing", newText: "// x" }] }, cwd), undefined);
});

test("@ and ~ paths are resolved the way Pi does", () => {
  const cwd = scratch({ "a.ts": "// existing\nx();\n" });
  assert.equal(decide("write", { path: "@a.ts", content: "// existing\nx();\ny();\n" }, cwd), undefined);
  assert.equal(decide("edit", { path: "@a.ts", edits: [{ oldText: "x();", newText: "x(); // new" }] }, cwd)?.block, true);
});

test("a FIFO or other non-regular file is not read", () => {
  const cwd = scratch({});
  execFileSync("mkfifo", [join(cwd, "job.sh")]);
  assert.equal(decide("write", { path: "job.sh", content: "# x\n" }, cwd), undefined);
});

test("a very large file is not scanned", () => {
  const cwd = scratch({});
  const big = "x = 1\n".repeat(600_000) + "# x\n";
  assert.equal(decide("write", { path: "big.py", content: big }, cwd), undefined);
});

test("a long minified line scans in linear time", () => {
  const started = performance.now();
  commentLines("x=1;/a/.test(y);a = b / c;".repeat(20000), "a.js");
  assert.ok(performance.now() - started < 1500, "took too long");
});

test("a malformed edits input is allowed through", () => {
  const cwd = scratch({ "a.ts": "x\n" });
  assert.equal(decide("edit", { path: "a.ts", edits: "nope" }, cwd), undefined);
  assert.equal(decide("edit", { path: "a.ts", edits: [null] }, cwd), undefined);
});

test("a moved comment is not new", () => {
  const cwd = scratch({ "a.ts": "// note\nconst a = 1;\nconst b = 2;\n" });
  const result = decide("edit", { path: "a.ts", edits: [{ oldText: "// note\nconst a = 1;\nconst b = 2;", newText: "const a = 1;\n// note\nconst b = 2;" }] }, cwd);
  assert.equal(result, undefined);
});

test("gosec's #nosec is allowed", () => {
  assert.deepEqual(added("b, err := os.ReadFile(fp) // #nosec G304\n", "a.go"), []);
});

test("a char literal that holds a quote does not open a string", () => {
  assert.deepEqual(added("char q = '\"'; // real\n", "a.c"), ["// real"]);
});

test("a backslash is literal inside shell single quotes and Go raw strings", () => {
  assert.deepEqual(added("echo 'C:\\' # real\n", "a.sh"), ["# real"]);
  assert.deepEqual(added("p := `C:\\` // real\n", "a.go"), ["// real"]);
});

test("<<WORD inside an open shell string is not a heredoc", () => {
  assert.deepEqual(added('x="a <<EOF\nb"\n# real\n', "a.sh"), ["# real"]);
});

test("a version-like comment counts as a pin only after an @ref in YAML", () => {
  assert.deepEqual(added("retries = 3  # v2\n", "a.py"), ["# v2"]);
  assert.deepEqual(added("timeout: 30 # v2\n", "a.yml"), ["# v2"]);
});

test("a template literal nested inside ${} does not end the outer template", () => {
  assert.deepEqual(added("const q = (s) => `'${s.replace(/'/g, `'\\\\''`)}'`;\n// real\n", "a.ts"), ["// real"]);
  assert.deepEqual(added("const a = `${`a`} //not`;\n", "a.ts"), []);
  assert.deepEqual(added("const a = `${ {b: 1}.b } //not`;\n// real\n", "a.ts"), ["// real"]);
});

test("a comment inside ${} is found", () => {
  assert.deepEqual(added("const a = `x ${/* why */ y}`;\n", "a.ts"), ["/* why */"]);
});

test("pathological single lines scan fast", () => {
  for (const [unit, path] of [["''", "a.yaml"], ["'a'", "a.yaml"], ["/[", "a.ts"], [";/", "a.ts"]]) {
    const started = performance.now();
    commentLines(unit.repeat(Math.ceil(1_000_000 / unit.length)), path);
    assert.ok(performance.now() - started < 1500, `${unit} in ${path} took ${Math.round(performance.now() - started)}ms`);
  }
});

test("braces inside ${} are counted, so a nested template stays a string", () => {
  assert.deepEqual(added("const a = `${ {a: 1}['a'] + `x // y` }`;\n", "a.ts"), []);
});

test("a line full of unclosed regex starts gives up early", () => {
  const started = performance.now();
  commentLines("x = /[".repeat(400_000), "a.js");
  assert.ok(performance.now() - started < 400, `took ${Math.round(performance.now() - started)}ms`);
});

test("YAML: a bare - | list item keeps its block scalar text", () => {
  assert.deepEqual(added("args:\n- -c\n- |\n  # shell comment\n  echo\n# real\n", "p.yml"), ["# real"]);
  assert.deepEqual(added("    args:\n    - |\n      # shell\n    - - >\n        # folded\n# real\n", "p.yml"), ["# real"]);
});

test("YAML: a block scalar with an anchor or tag keeps its text", () => {
  assert.deepEqual(added("args:\n- &run |\n  # shell\nb: !!str |\n  # text\n# real\n", "p.yml"), ["# real"]);
});

test("YAML: quoted strings can span lines", () => {
  assert.deepEqual(added('a: "# one\\\n  # two"\nb: \'x\n  # y\'\n# real\n', "p.yml"), ["# real"]);
});

test("YAML: a backslash does not escape inside single quotes", () => {
  assert.deepEqual(added("a: 'C:\\'  # real\nb: 1\n# also\n", "p.yml"), ["# real", "# also"]);
});

test("prose that starts with global, exported or eslint is still a comment", () => {
  assert.equal(added("// global flags and set them on context\n// exported fields are cleared\n// eslint is annoying here\n", "a.go").length, 3);
  assert.deepEqual(added("/* global window, document */\n/* exported init */\n/* eslint quotes: [\"error\", \"double\"] */\n// eslint-disable-next-line no-console\n", "a.js"), []);
});

test("the block reason tells the agent to keep existing comments, not delete them", () => {
  const cwd = scratch({ "k.ts": "x();\n" });
  const reason = decide("write", { path: "k.ts", content: "// new\nx();\n" }, cwd)?.reason ?? "";
  assert.match(reason, /Leave existing comments as they are/);
  assert.doesNotMatch(reason, /Deleting existing comments is fine/);
});

test("a Python module docstring is a comment", () => {
  assert.deepEqual(added('"""What this module does."""\nx = 1\n', "a.py"), ['"""What this module does."""']);
});

test("each line of a function docstring is a comment", () => {
  assert.deepEqual(added('def f():\n    """Explains f\n    over three lines\n    of text."""\n    return 1\n', "a.py"), ['"""Explains f', "over three lines", 'of text."""']);
});

test("class, async def, multi-line signature, raw and single-quoted docstrings are comments", () => {
  const src = 'class A:\n    "Doc A."\n\n    async def g(self):\n        r"""Doc g."""\n\n    def h(\n        self,\n        x,\n    ) -> int:\n        \'\'\'Doc h.\'\'\'\n        return x\n';
  assert.deepEqual(added(src, "a.py"), ['"Doc A."', 'r"""Doc g."""', "'''Doc h.'''"]);
});

test("a docstring after a shebang, comments-free preamble and blank lines is still the module docstring", () => {
  assert.deepEqual(added('#!/usr/bin/env python3\n\n"""Tool."""\nimport os\n', "a.py"), ['"""Tool."""']);
});

test("strings that are values, arguments or later statements are not docstrings", () => {
  const src = 'x = """\nnot a doc\n"""\nf("""arg""")\nitems = [\n    """item""",\n]\n\ndef g():\n    y = 1\n    """late string"""\n    return """value"""\n';
  assert.deepEqual(added(src, "a.py"), []);
});

test("an unchanged docstring is not added; a reworded one is", () => {
  const before = 'def f():\n    """Old words."""\n    return 1\n';
  assert.deepEqual(added('def f():\n    """Old words."""\n    return 2\n', "a.py", before), []);
  assert.deepEqual(added('def f():\n    """New words."""\n    return 1\n', "a.py", before), ['"""New words."""']);
});

test("the guard blocks a write that adds a docstring", () => {
  const result = decide("write", { path: "/tmp/no-comments-docstring-probe.py", content: 'def f():\n    """Doc."""\n    return 1\n' }, "/tmp");
  assert.match(String(result?.reason), /no-comments/);
});

test("a string inside an open def signature is not a docstring, even after a line ending in a colon", () => {
  assert.deepEqual(added('def f(x={"k":\n    """v"""}):\n    return x\n', "a.py"), []);
});

test("brackets inside strings in a def signature do not switch docstring detection off or on", () => {
  assert.deepEqual(added('def f(\n    sep: str = "[",\n):\n    """Doc."""\n\ndef g():\n    """Doc g."""\n', "a.py"), ['"""Doc."""', '"""Doc g."""']);
  assert.deepEqual(added('def f(x="("):\n    """Doc."""\n', "a.py"), ['"""Doc."""']);
  assert.deepEqual(added('def lparen(): return "("\n\ndef g(s):\n    if s.endswith(")"):\n        "a".join(s)\n', "a.py"), []);
});

test("a statement that only starts with a string is not a docstring", () => {
  for (const src of ['"".join(x)\n', 'def f(x):\n    "%s" % x\n', 'def f():\n    """a b""".split()\n', 'async def f():\n    "x" in y\n', 'def f():\n    """a\n    b""".split()\n']) {
    assert.deepEqual(added(src, "a.py"), [], src);
  }
  assert.deepEqual(added('def f():\n    """Doc."""; x = 1\n', "a.py"), ['"""Doc."""']);
  assert.deepEqual(added('def f():\n    """Doc."""  # note\n', "a.py"), ['"""Doc."""', "# note"]);
});

test("the block message says that Python docstrings count as comments", () => {
  const result = decide("write", { path: "/tmp/no-comments-docstring-probe.py", content: 'def f():\n    """Doc."""\n    return 1\n' }, "/tmp");
  assert.match(String(result?.reason), /docstrings count as comments/);
});
