import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeReplyStyle } from "./reply-style.ts";

const STYLE = "<reply-style>\n- Be brief.\n</reply-style>\n";
const dir = mkdtempSync(join(tmpdir(), "claude-reply-style-"));
const styleFile = join(dir, "reply-style.md");
writeFileSync(styleFile, STYLE);
const entry = join(import.meta.dirname, "reply-style.ts");

const input = (prompt: string) => JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt });

function runEntry(stdin: string, env: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = { ...process.env, CLAUDE_REPLY_STYLE_FILE: styleFile };
  for (const name of ["CLAUDE_REPLY_STYLE", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_ENTRYPOINT"]) delete base[name];
  return spawnSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", entry], { input: stdin, encoding: "utf8", env: { ...base, ...env } });
}

test("a typed prompt gets the style as additionalContext", () => {
  const out = JSON.parse(claudeReplyStyle(input("hello"), { CLAUDE_REPLY_STYLE_FILE: styleFile })!);
  assert.deepEqual(out, {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: STYLE.trim() },
  });
});

test("the entry prints that JSON and exits 0", () => {
  const run = runEntry(input("hello"));
  assert.equal(run.status, 0);
  assert.equal(run.stderr, "");
  assert.equal(JSON.parse(run.stdout).hookSpecificOutput.additionalContext, STYLE.trim());
});

test("CLAUDE_REPLY_STYLE=0 turns it off", () => {
  const run = runEntry(input("hello"), { CLAUDE_REPLY_STYLE: "0" });
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("a non-interactive run gets nothing", () => {
  for (const env of [{ CLAUDE_CODE_SESSION_ATTENDED: "0" }, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }]) {
    const run = runEntry(input("hello"), env);
    assert.deepEqual([run.status, run.stdout], [0, ""]);
  }
});

test("an interactive run still gets the style", () => {
  const run = runEntry(input("hello"), { CLAUDE_CODE_SESSION_ATTENDED: "1", CLAUDE_CODE_ENTRYPOINT: "cli" });
  assert.notEqual(run.stdout, "");
});

test("slash, shell, empty and already-styled prompts get nothing", () => {
  for (const prompt of ["/help", "!ls", "", "  \n ", "x\n<reply-style>\ny"]) {
    const run = runEntry(input(prompt));
    assert.deepEqual([prompt, run.status, run.stdout], [prompt, 0, ""]);
  }
});

test("bad input, a missing prompt, a missing style file and empty stdin fail open", () => {
  assert.deepEqual(
    ["not json", "", JSON.stringify({ hook_event_name: "UserPromptSubmit" })].map((stdin) => {
      const run = runEntry(stdin);
      return [run.status, run.stdout];
    }),
    [[0, ""], [0, ""], [0, ""]],
  );
  const run = runEntry(input("hello"), { CLAUDE_REPLY_STYLE_FILE: join(dir, "missing.md") });
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("the entry returns at once for /help when the style file is a FIFO", () => {
  const fifo = join(dir, "style.fifo");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const base: Record<string, string | undefined> = { ...process.env, CLAUDE_REPLY_STYLE_FILE: fifo };
  for (const name of ["CLAUDE_REPLY_STYLE", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_ENTRYPOINT"]) delete base[name];
  const run = spawnSync(
    "perl",
    ["-e", "alarm 2; exec @ARGV", "node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", entry],
    { input: input("/help"), encoding: "utf8", env: base },
  );
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});

test("a CRLF style file and an LF prompt that already has the tag get nothing", () => {
  const crlfFile = join(dir, "crlf.md");
  writeFileSync(crlfFile, STYLE.replaceAll("\n", "\r\n"));
  assert.equal(claudeReplyStyle(input("x\n<reply-style>\ny"), { CLAUDE_REPLY_STYLE_FILE: crlfFile }), null);
});
