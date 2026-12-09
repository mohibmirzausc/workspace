import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../../pi/extensions/no-comments.ts";
import { claudeNoComments, piCallFor } from "./no-comments.ts";

const dir = mkdtempSync(join(tmpdir(), "claude-no-comments-"));
const entry = join(import.meta.dirname, "no-comments.ts");

const fixture = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

const call = (tool_name: string, tool_input: Record<string, unknown>) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: dir });

function runEntry(stdin: string, env: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.CLAUDE_NO_COMMENTS;
  return spawnSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", entry], { input: stdin, encoding: "utf8", env: { ...base, ...env } });
}

const denial = (stdout: string) => JSON.parse(stdout).hookSpecificOutput;

test("Write that adds a comment is denied with Pi's reason", () => {
  const file_path = join(dir, "new.ts");
  const run = runEntry(call("Write", { file_path, content: "const a = 1;\n// explain a\n" }));
  assert.equal(run.status, 0);
  const out = denial(run.stdout);
  assert.equal(out.hookEventName, "PreToolUse");
  assert.equal(out.permissionDecision, "deny");
  assert.equal(out.permissionDecisionReason, decide("write", { path: file_path, content: "const a = 1;\n// explain a\n" }, dir)!.reason);
  assert.match(out.permissionDecisionReason, /^no-comments: this change adds 1 comment line to new\.ts:/);
});

test("Edit that adds a comment is denied", () => {
  const file_path = fixture("edit.ts", "const a = 1;\nconst b = 2;\n");
  const run = runEntry(call("Edit", { file_path, old_string: "const b = 2;", new_string: "const b = 2; // two" }));
  assert.equal(run.status, 0);
  assert.equal(denial(run.stdout).permissionDecision, "deny");
  assert.match(denial(run.stdout).permissionDecisionReason, /\/\/ two/);
});

test("Edit that adds a comment is denied with the same reason Pi gives for the same edit", () => {
  const file_path = fixture("same.ts", "const a = 1;\nconst b = 2;\n");
  const piReason = decide("edit", { path: file_path, oldText: "const b = 2;", newText: "const b = 2; // two" }, dir)!.reason;
  const run = runEntry(call("Edit", { file_path, old_string: "const b = 2;", new_string: "const b = 2; // two" }));
  assert.equal(denial(run.stdout).permissionDecisionReason, piReason);
});

test("MultiEdit that adds a comment in its second edit is denied", () => {
  const file_path = fixture("multi.py", "a = 1\nb = 2\n");
  const run = runEntry(call("MultiEdit", {
    file_path,
    edits: [
      { old_string: "a = 1", new_string: "a = 10" },
      { old_string: "b = 2", new_string: "b = 2\n# the b" },
    ],
  }));
  assert.equal(denial(run.stdout).permissionDecision, "deny");
  assert.match(denial(run.stdout).permissionDecisionReason, /# the b/);
});

test("MultiEdit applies edits in order, so a later edit can turn earlier text into a comment", () => {
  const file_path = fixture("order.ts", "const a = 1;\n");
  const out = claudeNoComments(call("MultiEdit", {
    file_path,
    edits: [
      { old_string: "const a = 1;", new_string: "const a = 1;\nXX" },
      { old_string: "XX", new_string: "// note" },
    ],
  }), {});
  assert.match(denial(out!).permissionDecisionReason, /\/\/ note/);
});

test("Edit with replace_all is judged on the real result: every replaced place counts", () => {
  const file_path = fixture("all.ts", "f(1);\nf(1);\n");
  const out = claudeNoComments(call("Edit", { file_path, old_string: "f(1);", new_string: "f(1); // call", replace_all: true }), {});
  assert.match(denial(out!).permissionDecisionReason, /adds 2 comment lines/);
});

test("Edit with replace_all that only changes code is allowed", () => {
  const file_path = fixture("all-clean.ts", "f(1);\nf(1);\n");
  assert.equal(claudeNoComments(call("Edit", { file_path, old_string: "f(1);", new_string: "g(1);", replace_all: true }), {}), null);
});

test("Edit with replace_all that does not match fails open", () => {
  const file_path = fixture("all-miss.ts", "f(1);\n");
  assert.equal(claudeNoComments(call("Edit", { file_path, old_string: "zzz", new_string: "// c", replace_all: true }), {}), null);
});

test("a clean edit is allowed with no output", () => {
  const file_path = fixture("clean.ts", "const a = 1;\n");
  const run = runEntry(call("Edit", { file_path, old_string: "const a = 1;", new_string: "const a = 2;" }));
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("a clean Write is allowed", () => {
  assert.equal(claudeNoComments(call("Write", { file_path: join(dir, "clean-new.ts"), content: "const a = 1;\n" }), {}), null);
});

test("a non-code file is allowed even with comment-looking text", () => {
  const file_path = join(dir, "notes.md");
  const run = runEntry(call("Write", { file_path, content: "// not code\n# heading\n" }));
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("existing comments that stay are not flagged", () => {
  const file_path = fixture("keep.ts", "// old\nconst a = 1;\n");
  assert.equal(claudeNoComments(call("Edit", { file_path, old_string: "const a = 1;", new_string: "const a = 2;" }), {}), null);
});

test("other tools are ignored", () => {
  assert.equal(claudeNoComments(call("Bash", { command: "echo // hi" }), {}), null);
  assert.equal(claudeNoComments(call("Read", { file_path: join(dir, "x.ts") }), {}), null);
});

test("CLAUDE_NO_COMMENTS=0 turns it off", () => {
  const file_path = join(dir, "off.ts");
  const run = runEntry(call("Write", { file_path, content: "// c\n" }), { CLAUDE_NO_COMMENTS: "0" });
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("PI_NO_COMMENTS=0 does not turn the Claude hook off", () => {
  const file_path = join(dir, "pi-off.ts");
  const run = runEntry(call("Write", { file_path, content: "// c\n" }), { PI_NO_COMMENTS: "0" });
  assert.equal(denial(run.stdout).permissionDecision, "deny");
});

test("malformed JSON fails open", () => {
  const run = runEntry("{not json");
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("empty stdin fails open", () => {
  const run = runEntry("");
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("unexpected input shapes fail open", () => {
  for (const input of [{}, { file_path: 3 }, { file_path: join(dir, "a.ts") }, { file_path: join(dir, "a.ts"), edits: "x" }]) {
    for (const tool of ["Write", "Edit", "MultiEdit"]) {
      const run = runEntry(call(tool, input));
      assert.deepEqual([tool, run.status, run.stdout], [tool, 0, ""]);
    }
  }
});

test("a missing file with replace_all fails open", () => {
  const run = runEntry(call("Edit", { file_path: join(dir, "missing.ts"), old_string: "a", new_string: "// b", replace_all: true }));
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("a Write whose content is not a string fails open", () => {
  for (const content of [["// note"], 3, null, { a: 1 }]) {
    const run = runEntry(call("Write", { file_path: join(dir, "bad-content.ts"), content }));
    assert.deepEqual([run.status, run.stdout], [0, ""]);
  }
});

test("a non-boolean replace_all on Edit fails open", () => {
  const file_path = fixture("bad-flag.ts", "f(1);\nf(1);\n");
  for (const replace_all of ["true", 1, null, ["x"]]) {
    const run = runEntry(call("Edit", { file_path, old_string: "f(1);", new_string: "f(1); // call", replace_all }));
    assert.deepEqual([run.status, run.stdout], [0, ""]);
  }
});

test("a non-boolean replace_all inside a MultiEdit edit fails open", () => {
  const file_path = fixture("bad-flag-multi.ts", "f(1);\nf(1);\n");
  for (const replace_all of ["true", 1, null]) {
    const run = runEntry(call("MultiEdit", { file_path, edits: [{ old_string: "f(1);", new_string: "f(1); // call", replace_all }] }));
    assert.deepEqual([run.status, run.stdout], [0, ""]);
  }
});

test("a boolean replace_all false on Edit still reaches Pi's judgement", () => {
  const file_path = fixture("flag-false.ts", "f(1);\n");
  const run = runEntry(call("Edit", { file_path, old_string: "f(1);", new_string: "f(1); // call", replace_all: false }));
  assert.equal(denial(run.stdout).permissionDecision, "deny");
});

test("a relative file_path is resolved against payload.cwd, not the process cwd", () => {
  const other = mkdtempSync(join(tmpdir(), "claude-no-comments-other-"));
  fixture("rel.ts", "f(1);\nf(1);\n");
  const stdin = (tool_name: string, tool_input: Record<string, unknown>) => JSON.stringify({ tool_name, tool_input, cwd: dir });
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.CLAUDE_NO_COMMENTS;
  const run = (input: string) => spawnSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", entry], { input, encoding: "utf8", cwd: other, env: base });
  const all = run(stdin("Edit", { file_path: "rel.ts", old_string: "f(1);", new_string: "f(1); // call", replace_all: true }));
  assert.match(denial(all.stdout).permissionDecisionReason, /adds 2 comment lines/);
  const multi = run(stdin("MultiEdit", { file_path: "rel.ts", edits: [{ old_string: "f(1);", new_string: "f(1); // call" }] }));
  assert.equal(denial(multi.stdout).permissionDecision, "deny");
});

test("a file name that differs from another only by a no-break space is judged as itself", () => {
  const plain = fixture("a b.ts", "g(1);\n");
  const nbsp = fixture("a\u00a0b.ts", "f(1);\nf(1);\n");
  const all = claudeNoComments(call("Edit", { file_path: nbsp, old_string: "f(1);", new_string: "f(1); // call", replace_all: true }), {});
  assert.match(denial(all!).permissionDecisionReason, /adds 2 comment lines/);
  assert.equal(claudeNoComments(call("Edit", { file_path: plain, old_string: "f(1);", new_string: "f(1); // call", replace_all: true }), {}), null);
  const single = claudeNoComments(call("Edit", { file_path: nbsp, old_string: "f(1);\nf(1);", new_string: "f(1);\nf(1); // call" }), {});
  assert.equal(denial(single!).permissionDecision, "deny");
  const multi = claudeNoComments(call("MultiEdit", { file_path: nbsp, edits: [{ old_string: "f(1);", new_string: "f(1); // call" }] }), {});
  assert.equal(denial(multi!).permissionDecision, "deny");
  assert.equal(claudeNoComments(call("Edit", { file_path: plain, old_string: "f(1);", new_string: "f(1); // call" }), {}), null);
});

test("a file name starting with @ is read literally", () => {
  const at = fixture("@at.ts", "f(1);\n");
  fixture("at.ts", "g(1);\n");
  const single = claudeNoComments(call("Edit", { file_path: at, old_string: "f(1);", new_string: "f(1); // call" }), {});
  assert.equal(denial(single!).permissionDecision, "deny");
  const relative = claudeNoComments(call("Edit", { file_path: "@at.ts", old_string: "f(1);", new_string: "f(1); // call" }), {});
  assert.equal(denial(relative!).permissionDecision, "deny");
});

test("a file name starting with ~ is read literally", () => {
  fixture("~tilde.ts", "f(1);\nf(1);\n");
  const out = claudeNoComments(call("Edit", { file_path: "~tilde.ts", old_string: "f(1);", new_string: "f(1); // call", replace_all: true }), {});
  assert.match(denial(out!).permissionDecisionReason, /adds 2 comment lines/);
});

const fifo = (name: string) => {
  const path = join(dir, name);
  assert.equal(spawnSync("mkfifo", [path]).status, 0);
  return path;
};

test("a FIFO target returns at once for every edit tool", () => {
  const file_path = fifo("pipe.ts");
  const inputs: [string, Record<string, unknown>][] = [
    ["Edit", { file_path, old_string: "a", new_string: "// b", replace_all: true }],
    ["Edit", { file_path, old_string: "a", new_string: "// b" }],
    ["MultiEdit", { file_path, edits: [{ old_string: "a", new_string: "// b" }] }],
  ];
  for (const [tool, input] of inputs) {
    const started = Date.now();
    const run = spawnSync("perl", ["-e", "alarm 2; exec @ARGV", "node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", entry], { input: call(tool, input), encoding: "utf8" });
    assert.deepEqual([tool, run.status, run.stdout], [tool, 0, ""]);
    assert.ok(Date.now() - started < 1900, `${tool} took ${Date.now() - started} ms`);
  }
});

test("an oversized file is not read or simulated", () => {
  const file_path = fixture("huge.ts", `${"f(1);\n".repeat(400_000)}`);
  for (const [tool, input] of [
    ["Edit", { file_path, old_string: "f(1);", new_string: "f(1); // call", replace_all: true }],
    ["MultiEdit", { file_path, edits: [{ old_string: "f(1);", new_string: "f(1); // call" }] }],
  ] as [string, Record<string, unknown>][]) {
    const started = Date.now();
    assert.equal(piCallFor(tool, input, dir), undefined);
    assert.equal(claudeNoComments(call(tool, input), {}), null);
    assert.ok(Date.now() - started < 1000);
  }
});

test("a replace_all whose result would pass the size limit is not built", () => {
  const file_path = fixture("expand.ts", "a".repeat(1_900_000));
  const started = Date.now();
  assert.equal(piCallFor("Edit", { file_path, old_string: "a", new_string: `a${" // c".repeat(200)}`, replace_all: true }, dir), undefined);
  assert.equal(piCallFor("MultiEdit", { file_path, edits: [{ old_string: "a", new_string: `a${" // c".repeat(200)}`, replace_all: true }] }, dir), undefined);
  assert.ok(Date.now() - started < 1000);
});

test("a replace_all that stays within the size limit is still judged", () => {
  const file_path = fixture("near-limit.ts", "f(1);\n".repeat(10));
  const out = claudeNoComments(call("Edit", { file_path, old_string: "f(1);", new_string: "f(1); // call", replace_all: true }), {});
  assert.match(denial(out!).permissionDecisionReason, /adds 10 comment lines/);
});

test("replace_all matches a multi-line old_string against a CRLF file, as Claude Code does", () => {
  const file_path = fixture("crlf.ts", "f(1);\r\ng(2);\r\nf(1);\r\ng(2);\r\n");
  const edit = { old_string: "f(1);\ng(2);", new_string: "f(1); // call\ng(2);" };
  const all = claudeNoComments(call("Edit", { file_path, ...edit, replace_all: true }), {});
  assert.match(denial(all!).permissionDecisionReason, /adds 2 comment lines/);
  const multi = claudeNoComments(call("MultiEdit", { file_path, edits: [{ ...edit, replace_all: true }] }), {});
  assert.match(denial(multi!).permissionDecisionReason, /adds 2 comment lines/);
});

test("replace_all on a CRLF file with a clean multi-line replacement is allowed", () => {
  const file_path = fixture("crlf-clean.ts", "f(1);\r\ng(2);\r\nf(1);\r\ng(2);\r\n");
  assert.equal(claudeNoComments(call("Edit", { file_path, old_string: "f(1);\ng(2);", new_string: "f(1);\nh(3);", replace_all: true }), {}), null);
});

const notebook = (name: string, cells: Record<string, unknown>[], metadata: Record<string, unknown> = { kernelspec: { language: "python" } }) =>
  fixture(name, JSON.stringify({ cells, metadata, nbformat: 4, nbformat_minor: 5 }));

const codeCell = (id: string, source: string | string[]) => ({ id, cell_type: "code", metadata: {}, outputs: [], execution_count: null, source });
const markdownCell = (id: string, source: string) => ({ id, cell_type: "markdown", metadata: {}, source });

const notebookCall = (input: Record<string, unknown>) => call("NotebookEdit", input);

test("NotebookEdit replacing a code cell with a comment is denied with Pi's reason naming the notebook", () => {
  const notebook_path = notebook("deny.ipynb", [codeCell("a1", "x = 0")]);
  const out = claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: "# LIVE285\nx = 1", cell_type: "code", edit_mode: "replace" }), {});
  const reason = denial(out!).permissionDecisionReason;
  assert.equal(denial(out!).permissionDecision, "deny");
  assert.ok(reason.startsWith(`no-comments: this change adds 1 comment line to ${notebook_path} (code cell):`), reason);
  assert.match(reason, /# LIVE285/);
  assert.equal(reason.includes("notebook-cell"), false);
});

test("NotebookEdit inserting a code cell with a comment is denied", () => {
  const notebook_path = notebook("insert-deny.ipynb", [codeCell("a1", "x = 0")]);
  const out = claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: "y = 1  # why", cell_type: "code", edit_mode: "insert" }), {});
  assert.match(denial(out!).permissionDecisionReason, /# why/);
});

test("NotebookEdit with a code cell without comments is allowed", () => {
  const notebook_path = notebook("clean.ipynb", [codeCell("a1", "x = 0")]);
  const run = runEntry(notebookCall({ notebook_path, cell_id: "a1", new_source: "x = 2", cell_type: "code", edit_mode: "replace" }));
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("NotebookEdit into a markdown cell with a # heading is allowed", () => {
  const notebook_path = notebook("markdown.ipynb", [markdownCell("m1", "text")]);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "m1", new_source: "# Title\nprose", cell_type: "markdown", edit_mode: "replace" }), {}), null);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "m1", new_source: "# Title", edit_mode: "replace" }), {}), null);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, new_source: "# Title", cell_type: "markdown", edit_mode: "insert" }), {}), null);
});

test("NotebookEdit delete is allowed", () => {
  const notebook_path = notebook("delete.ipynb", [codeCell("a1", "# old\nx = 0")]);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: "# nope", edit_mode: "delete" }), {}), null);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", edit_mode: "delete" }), {}), null);
});

test("NotebookEdit without cell_type judges the type of the cell it replaces, found by id or by cell-N index", () => {
  const notebook_path = notebook("lookup.ipynb", [markdownCell("m1", "text"), codeCell("c1", "x = 0")]);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "m1", new_source: "# Title" }), {}), null);
  assert.match(denial(claudeNoComments(notebookCall({ notebook_path, cell_id: "c1", new_source: "# c" }), {})!).permissionDecisionReason, /# c/);
  assert.match(denial(claudeNoComments(notebookCall({ notebook_path, cell_id: "cell-1", new_source: "# c" }), {})!).permissionDecisionReason, /# c/);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "cell-0", new_source: "# Title" }), {}), null);
});

test("NotebookEdit keeps comments the replaced cell already had, as Edit does in a file", () => {
  const notebook_path = notebook("keep.ipynb", [codeCell("a1", ["# old\n", "x = 0"])]);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: "# old\nx = 1", cell_type: "code" }), {}), null);
  assert.match(denial(claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: "# old\n# new\nx = 1", cell_type: "code" }), {})!).permissionDecisionReason, /adds 1 comment line/);
});

test("NotebookEdit judges the code by the kernel language: python, language_info fallback, default python", () => {
  const javascript = notebook("js.ipynb", [codeCell("a1", "")], { kernelspec: { language: "javascript" } });
  assert.notEqual(claudeNoComments(notebookCall({ notebook_path: javascript, cell_id: "a1", new_source: "const a = 1; // c", cell_type: "code" }), {}), null);
  assert.equal(claudeNoComments(notebookCall({ notebook_path: javascript, cell_id: "a1", new_source: "a = 1 # not a js comment", cell_type: "code" }), {}), null);
  const info = notebook("info.ipynb", [codeCell("a1", "")], { language_info: { name: "R" } });
  assert.notEqual(claudeNoComments(notebookCall({ notebook_path: info, cell_id: "a1", new_source: "x <- 1 # c", cell_type: "code" }), {}), null);
  const bare = notebook("bare.ipynb", [codeCell("a1", "")], {});
  assert.notEqual(claudeNoComments(notebookCall({ notebook_path: bare, cell_id: "a1", new_source: "x = 1 # c", cell_type: "code" }), {}), null);
  const unknown = notebook("unknown.ipynb", [codeCell("a1", "")], { kernelspec: { language: "julia" } });
  assert.equal(claudeNoComments(notebookCall({ notebook_path: unknown, cell_id: "a1", new_source: "x = 1 # c", cell_type: "code" }), {}), null);
});

test("NotebookEdit treats a tool-directive line as decide() does in a file, and a shebang-like line in a cell as code", () => {
  const notebook_path = notebook("directive.ipynb", [codeCell("a1", "")]);
  const source = "import os  # type: ignore\nx = 1  # noqa\n";
  assert.equal(decide("write", { path: join(dir, "directive.py"), content: source }, dir), undefined);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: source, cell_type: "code" }), {}), null);
  const shebang = "#!/usr/bin/env python\nx = 1\n";
  assert.equal(
    claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: shebang, cell_type: "code" }), {}) === null,
    decide("write", { path: join(dir, "shebang.py"), content: shebang }, dir) === undefined,
  );
});

test("NotebookEdit fails open on bad input, a missing or invalid notebook, and an unreadable cell id", () => {
  const good = notebook("good.ipynb", [codeCell("a1", "x = 0")]);
  const invalid = fixture("invalid.ipynb", "{not json");
  const inputs: Record<string, unknown>[] = [
    {},
    { notebook_path: 3, new_source: "# c", cell_type: "code" },
    { notebook_path: good, new_source: 3, cell_type: "code" },
    { notebook_path: good, new_source: ["# c"], cell_type: "code" },
    { notebook_path: join(dir, "missing.ipynb"), new_source: "# c", cell_type: "code" },
    { notebook_path: invalid, new_source: "# c", cell_type: "code" },
    { notebook_path: good, cell_id: "nope", new_source: "# c" },
    { notebook_path: good, cell_id: 7, new_source: "# c" },
    { notebook_path: good, cell_id: "a1", new_source: "# c", cell_type: "raw" },
    { notebook_path: good, cell_id: "a1", new_source: "# c", cell_type: "code", edit_mode: "bogus" },
  ];
  for (const input of inputs) {
    const run = runEntry(notebookCall(input));
    assert.deepEqual([JSON.stringify(input), run.status, run.stdout], [JSON.stringify(input), 0, ""]);
  }
});

test("NotebookEdit comment check follows CLAUDE_NO_COMMENTS=0", () => {
  const notebook_path = notebook("off.ipynb", [codeCell("a1", "x = 0")]);
  const run = runEntry(notebookCall({ notebook_path, cell_id: "a1", new_source: "# c", cell_type: "code" }), { CLAUDE_NO_COMMENTS: "0" });
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("NotebookEdit judges a %%bash cell as shell on the body after the magic line", () => {
  const notebook_path = notebook("magic-bash.ipynb", [codeCell("a1", "x = 0")]);
  const allowed = '%%bash\ntrimmed=${path#prefix/}\necho "$trimmed"\n';
  assert.equal(decide("write", { path: join(dir, "allowed.sh"), content: 'trimmed=${path#prefix/}\necho "$trimmed"\n' }, dir) === undefined, true);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: allowed, cell_type: "code" }), {}), null);
  const out = claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: "%%bash\n# note\nls\n", cell_type: "code" }), {});
  assert.match(denial(out!).permissionDecisionReason, /# note/);
  for (const first of ["%%sh", "%%script bash", "%%script sh --bg"]) {
    assert.notEqual(claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: `${first}\n# note\nls\n`, cell_type: "code" }), {}), null, first);
  }
});

test("NotebookEdit gives no decision for a cell starting with any other %% magic", () => {
  const notebook_path = notebook("magic-other.ipynb", [codeCell("a1", "x = 0")]);
  for (const first of ["%%markdown", "%%html", "%%latex", "%%writefile out.txt", "%%javascript", "%%bashful"]) {
    assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "a1", new_source: `${first}\n# Results\n`, cell_type: "code" }), {}), null, first);
  }
});

test("NotebookEdit uses the old cell as baseline only when it was a code cell", () => {
  const notebook_path = notebook("baseline.ipynb", [markdownCell("m1", "# Results"), codeCell("c1", "# Results\nx = 0")]);
  const toCode = claudeNoComments(notebookCall({ notebook_path, cell_id: "m1", new_source: "# Results", cell_type: "code" }), {});
  assert.match(denial(toCode!).permissionDecisionReason, /# Results/);
  assert.equal(claudeNoComments(notebookCall({ notebook_path, cell_id: "c1", new_source: "# Results\nx = 1", cell_type: "code" }), {}), null);
});

test("NotebookEdit gives no decision when the replace target cannot be resolved, even with an explicit cell_type", () => {
  const notebook_path = notebook("unresolved.ipynb", [codeCell("a1", "x = 0")]);
  for (const cell_id of ["nope", "cell-9", 7, undefined]) {
    const run = runEntry(notebookCall({ notebook_path, cell_id, new_source: "# c", cell_type: "code", edit_mode: "replace" }));
    assert.deepEqual([String(cell_id), run.status, run.stdout], [String(cell_id), 0, ""]);
  }
  assert.notEqual(claudeNoComments(notebookCall({ notebook_path, cell_id: "nope", new_source: "# c", cell_type: "code", edit_mode: "insert" }), {}), null);
});
