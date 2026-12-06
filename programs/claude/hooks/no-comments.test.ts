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
