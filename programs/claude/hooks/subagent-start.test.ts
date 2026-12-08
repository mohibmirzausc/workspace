import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripHeader, subagentStartOutput } from "./subagent-start.ts";

const SPAWN_TIMEOUT_MS = 10000;
const entry = join(import.meta.dirname, "subagent-start.ts");

const BUILTIN_BODIES: Record<string, string> = {
  scout: "You are a scouting subagent running inside pi.",
  worker: "You are `worker`: the implementation subagent.",
  reviewer: "You are a disciplined review subagent.",
  delegate: "You are a delegated agent.",
  "probe-reviewer": "You are a review subagent that can run commands to check what it reviews.",
};

function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "claude-subagent-start-"));
  const builtin = join(home, ".pi", "agent", "npm", "node_modules", "pi-subagents", "agents");
  mkdirSync(builtin, { recursive: true });
  for (const [type, line] of Object.entries(BUILTIN_BODIES)) {
    writeFileSync(join(builtin, `${type}.md`), `---\nname: ${type}\ntools: HEADERONLY\n---\n\n${line}\n\nSecond paragraph.\n`);
  }
  return home;
}

const input = (agentType: string) => JSON.stringify({ hook_event_name: "SubagentStart", agent_type: agentType });

function context(output: string | null): string {
  assert.notEqual(output, null);
  const parsed = JSON.parse(output!);
  assert.equal(parsed.hookSpecificOutput.hookEventName, "SubagentStart");
  return parsed.hookSpecificOutput.additionalContext;
}

function runEntry(stdin: string, home: string) {
  const env = { ...process.env, CLAUDE_SUBAGENT_HOME: home };
  return spawnSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", entry], { input: stdin, encoding: "utf8", env, timeout: SPAWN_TIMEOUT_MS });
}

for (const [type, line] of Object.entries(BUILTIN_BODIES)) {
  test(`${type} gets the pi-subagents builtin body`, () => {
    const text = context(subagentStartOutput(input(type), fakeHome()));
    assert.ok(text.startsWith(line));
    assert.ok(text.includes("Second paragraph."));
  });
}

test("the header is stripped", () => {
  const text = context(subagentStartOutput(input("worker"), fakeHome()));
  assert.ok(!text.includes("name: worker"));
  assert.ok(!text.includes("HEADERONLY"));
  assert.ok(!text.startsWith("---"));
});

test("the Claude Code notes block follows the body", () => {
  const text = context(subagentStartOutput(input("scout"), fakeHome()));
  assert.ok(text.includes("## Claude Code notes"));
  assert.ok(text.includes("don't run `mem new-session`"));
  assert.ok(text.includes("contact_supervisor does not exist"));
  assert.ok(text.includes("watchdog_diff does not exist"));
  assert.ok(text.includes("Only if Bash is available and Grep or Glob is missing, use rg, find and ls in Bash"));
  assert.ok(text.includes("The `reviewer` type has no Bash and never runs commands: it uses Read, the diff and the files given in its task, and says in its report what it could not inspect"));
  assert.ok(text.includes("return the full result in your final message unless the task asks for a file"));
  assert.ok(text.includes("Ignore Pi extension and subagentOnlyExtensions setup"));
  assert.ok(text.includes("Write files only when the task gives you ownership of them"));
  assert.ok(text.includes("override any Pi-specific mechanics"));
  assert.ok(text.indexOf("Second paragraph.") < text.indexOf("## Claude Code notes"));
});

test("a user file wins over the builtin", () => {
  const home = fakeHome();
  mkdirSync(join(home, ".pi", "agent", "agents"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "agents", "scout.md"), "---\nname: scout\n---\nUSER SCOUT BODY\n");
  const text = context(subagentStartOutput(input("scout"), home));
  assert.ok(text.startsWith("USER SCOUT BODY"));
  assert.ok(!text.includes(BUILTIN_BODIES.scout));
});

test("the notes keep the reviewer's no-Bash line apart from probe-reviewer", () => {
  const text = context(subagentStartOutput(input("probe-reviewer"), fakeHome()));
  assert.ok(text.includes("The `reviewer` type has no Bash and never runs commands:"));
  assert.ok(!text.includes("A reviewer has no Bash"));
  assert.ok(text.includes("The `probe-reviewer` type has only Bash: every Bash command runs inside the nono sandbox in a scratch folder, and its other tools are denied."));
  assert.ok(text.includes("The `mem` CLI is denied inside the sandbox, so put findings in the final report."));
});

test("the probe-reviewer notes state the Claude sandbox network and write limits", () => {
  const text = context(subagentStartOutput(input("probe-reviewer"), fakeHome()));
  assert.ok(text.includes("the network is limited to what the sandbox policy allows, not absent, and writes go to the scratch folder plus the system temp folders (/tmp and /var/folders), not the scratch folder alone."));
});

test("an unknown agent type gets no output", () => {
  assert.equal(subagentStartOutput(input("general-purpose"), fakeHome()), null);
  assert.equal(subagentStartOutput(JSON.stringify({ hook_event_name: "SubagentStart" }), fakeHome()), null);
});

test("the entry prints the hook JSON for a listed type", () => {
  const run = runEntry(input("delegate"), fakeHome());
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0);
  assert.equal(run.stderr, "");
  assert.ok(JSON.parse(run.stdout).hookSpecificOutput.additionalContext.startsWith(BUILTIN_BODIES.delegate));
});

test("the entry prints nothing for an unlisted type", () => {
  const run = runEntry(input("general-purpose"), fakeHome());
  assert.equal(run.error, undefined);
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("a missing body file prints nothing, exits 0 and says why on stderr", () => {
  const home = mkdtempSync(join(tmpdir(), "claude-subagent-start-empty-"));
  const run = runEntry(input("reviewer"), home);
  assert.equal(run.error, undefined);
  assert.deepEqual([run.status, run.stdout], [0, ""]);
  assert.match(run.stderr, /no usable Pi agent file for reviewer/);
});

test("invalid JSON prints nothing and exits 0", () => {
  const run = runEntry("not json", fakeHome());
  assert.equal(run.error, undefined);
  assert.deepEqual([run.status, run.stdout], [0, ""]);
  assert.notEqual(run.stderr, "");
});

const userFile = (home: string) => join(home, ".pi", "agent", "agents", "scout.md");

function withUserSlot(prepare: (file: string) => void): string {
  const home = fakeHome();
  mkdirSync(join(home, ".pi", "agent", "agents"), { recursive: true });
  prepare(userFile(home));
  return home;
}

test("a leading BOM before the header is stripped", () => {
  assert.equal(stripHeader("\uFEFF---\nname: x\n---\nBODY\n"), "BODY");
});

test("a CRLF header is stripped", () => {
  assert.equal(stripHeader("---\r\nname: x\r\n---\r\nBODY\r\n"), "BODY");
});

test("an empty header is stripped", () => {
  assert.equal(stripHeader("---\n---\nBODY\n"), "BODY");
});

test("a header closed at end of file leaves an empty body", () => {
  assert.equal(stripHeader("---\nname: x\n---"), "");
});

test("a body line of four dashes is not a header marker", () => {
  assert.equal(stripHeader("---\nname: x\n----\nstill header\n---\nBODY\n"), "BODY");
  assert.equal(stripHeader("BODY\n----\nmore\n"), "BODY\n----\nmore");
});

test("a line starting with three dashes and text is not a marker", () => {
  assert.equal(stripHeader("---text\nBODY\n"), "---text\nBODY");
  assert.equal(stripHeader("---\nname: x\n---text\n---\nBODY\n"), "BODY");
});

test("a file without an opening marker is the body", () => {
  assert.equal(stripHeader("\n  BODY\n---\nmore\n"), "BODY\n---\nmore");
});

test("an unterminated header makes the whole file the body", () => {
  assert.equal(stripHeader("---\nname: x\nBODY\n"), "---\nname: x\nBODY");
});

test("a directory in the user slot falls back to the builtin", () => {
  const home = withUserSlot((file) => mkdirSync(file));
  assert.ok(context(subagentStartOutput(input("scout"), home)).startsWith(BUILTIN_BODIES.scout));
});

test("an oversize user file is skipped for the builtin", () => {
  const home = withUserSlot((file) => writeFileSync(file, `USER BODY\n${"x".repeat(256 * 1024)}`));
  assert.ok(context(subagentStartOutput(input("scout"), home)).startsWith(BUILTIN_BODIES.scout));
});

test("a user file of exactly 256 KiB is read", () => {
  const home = withUserSlot((file) => writeFileSync(file, `USER BODY\n${"x".repeat(256 * 1024 - 10)}`));
  assert.ok(context(subagentStartOutput(input("scout"), home)).startsWith("USER BODY"));
});

test("an unreadable user file falls back to the builtin", { skip: process.getuid?.() === 0 }, () => {
  const home = withUserSlot((file) => writeFileSync(file, "USER BODY\n", { mode: 0o000 }));
  assert.ok(context(subagentStartOutput(input("scout"), home)).startsWith(BUILTIN_BODIES.scout));
});

test("a FIFO in the user slot falls back to the builtin without hanging", { timeout: SPAWN_TIMEOUT_MS }, () => {
  const home = withUserSlot((file) => {
    const made = spawnSync("mkfifo", [file], { timeout: SPAWN_TIMEOUT_MS });
    assert.equal(made.error, undefined);
    assert.equal(made.status, 0);
  });
  const run = runEntry(input("scout"), home);
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0);
  assert.ok(JSON.parse(run.stdout).hookSpecificOutput.additionalContext.startsWith(BUILTIN_BODIES.scout));
});

test("with no usable file left there is no output", () => {
  const home = withUserSlot((file) => mkdirSync(file));
  const builtin = join(home, ".pi", "agent", "npm", "node_modules", "pi-subagents", "agents", "scout.md");
  rmSync(builtin);
  mkdirSync(builtin);
  assert.equal(subagentStartOutput(input("scout"), home), null);
});
