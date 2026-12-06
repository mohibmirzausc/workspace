import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STYLE = "<reply-style>\n- Be brief.\n</reply-style>\n";

const dir = mkdtempSync(join(tmpdir(), "reply-style-"));
const styleFile = join(dir, "reply-style.md");
writeFileSync(styleFile, STYLE);
process.env.PI_REPLY_STYLE_FILE = styleFile;
const { default: register, replyStyleFor } = await import("./reply-style.ts");

function handler(): (event: any, ctx: any) => Promise<any> {
  let registered: any;
  register({ on: (_name: string, fn: any) => (registered = fn) });
  return registered;
}

test("a typed prompt gets the trimmed style", () => {
  assert.equal(replyStyleFor("hello", () => STYLE), STYLE.trim());
});

test("an empty or blank prompt gets nothing", () => {
  assert.equal(replyStyleFor("", () => STYLE), null);
  assert.equal(replyStyleFor("  \n ", () => STYLE), null);
});

test("a slash command or shell line gets nothing", () => {
  assert.equal(replyStyleFor("/help", () => STYLE), null);
  assert.equal(replyStyleFor("!ls", () => STYLE), null);
});

test("a prompt that already contains the first line gets nothing", () => {
  assert.equal(replyStyleFor("a\n<reply-style>\nb", () => STYLE), null);
});

test("an empty style gets nothing", () => {
  assert.equal(replyStyleFor("hello", () => " \n"), null);
});

test("Pi appends the style to an interactive prompt in a UI session", async () => {
  const result = await handler()({ text: "hello", source: "interactive", images: [] }, { hasUI: true });
  assert.deepEqual(result, { action: "transform", text: `hello\n\n${STYLE.trim()}`, images: [] });
});

test("Pi leaves non-interactive sources, no-UI sessions and commands alone", async () => {
  const on = handler();
  assert.deepEqual(await on({ text: "hello", source: "rpc" }, { hasUI: true }), { action: "continue" });
  assert.deepEqual(await on({ text: "hello", source: "interactive" }, { hasUI: false }), { action: "continue" });
  assert.deepEqual(await on({ text: "/x", source: "interactive" }, { hasUI: true }), { action: "continue" });
});

test("a skipped prompt never calls the loader", () => {
  const loader = () => {
    throw new Error("loader called");
  };
  for (const prompt of ["", "  \n ", "/help", "!ls"]) assert.equal(replyStyleFor(prompt, loader), null);
});

test("a CRLF style file and an LF prompt that already has the tag get nothing", () => {
  const crlf = "<reply-style>\r\n- Be brief.\r\n</reply-style>\r\n";
  assert.equal(replyStyleFor("x\n<reply-style>\ny", () => crlf), null);
  assert.notEqual(replyStyleFor("hello", () => crlf), null);
});

test("Pi returns at once for /help when the style file is a FIFO", () => {
  const fifo = join(dir, "style.fifo");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const script = `process.env.PI_REPLY_STYLE_FILE=${JSON.stringify(fifo)};
const { default: register } = await import(${JSON.stringify(new URL("./reply-style.ts", import.meta.url).href)});
let on; register({ on: (_n, f) => (on = f) });
const r = await on({ text: "/help", source: "interactive" }, { hasUI: true });
process.stdout.write(JSON.stringify(r));`;
  const run = spawnSync(
    "perl",
    ["-e", "alarm 2; exec @ARGV", "node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", script],
    { encoding: "utf8" },
  );
  assert.deepEqual([run.status, run.stdout], [0, '{"action":"continue"}']);
});
