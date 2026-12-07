import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subagentStartOutput } from "./subagent-start.ts";

const entry = join(import.meta.dirname, "subagent-start.ts");

const BUILTIN_BODIES: Record<string, string> = {
  scout: "You are a scouting subagent running inside pi.",
  worker: "You are `worker`: the implementation subagent.",
  reviewer: "You are a disciplined review subagent.",
  delegate: "You are a delegated agent.",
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
  return spawnSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", entry], { input: stdin, encoding: "utf8", env });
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
  assert.ok(text.includes("contact_supervisor does not exist"));
  assert.ok(text.includes("watchdog_diff does not exist"));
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

test("an unknown agent type gets no output", () => {
  assert.equal(subagentStartOutput(input("general-purpose"), fakeHome()), null);
  assert.equal(subagentStartOutput(JSON.stringify({ hook_event_name: "SubagentStart" }), fakeHome()), null);
});

test("the entry prints the hook JSON for a listed type", () => {
  const run = runEntry(input("delegate"), fakeHome());
  assert.equal(run.status, 0);
  assert.equal(run.stderr, "");
  assert.ok(JSON.parse(run.stdout).hookSpecificOutput.additionalContext.startsWith(BUILTIN_BODIES.delegate));
});

test("the entry prints nothing for an unlisted type", () => {
  const run = runEntry(input("general-purpose"), fakeHome());
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
});

test("a missing body file prints nothing, exits 0 and says why on stderr", () => {
  const home = mkdtempSync(join(tmpdir(), "claude-subagent-start-empty-"));
  const run = runEntry(input("reviewer"), home);
  assert.deepEqual([run.status, run.stdout], [0, ""]);
  assert.match(run.stderr, /no Pi agent file for reviewer/);
});

test("invalid JSON prints nothing and exits 0", () => {
  const run = runEntry("not json", fakeHome());
  assert.deepEqual([run.status, run.stdout], [0, ""]);
  assert.notEqual(run.stderr, "");
});
