import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Finding = { title: string; severity: string; location: string; issue: string; evidence: string };
type Reply = { findings: Finding[] } | "missing" | "throws" | "blocked";
type Launch = { key: string; agent: string; cwd: string; task: string };

const source = readFileSync(join(import.meta.dirname, "saturation-loop.js"), "utf8");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const high = (title = "bug"): Finding => ({ title, severity: "major", location: "a.ts:1", issue: "breaks", evidence: "line 1" });
const low = (title = "nit"): Finding => ({ title, severity: "minor", location: "a.ts:2", issue: "meh", evidence: "line 2" });
const round = (...findings: Finding[]): Reply => ({ findings });

async function runLoop(script: Record<string, Reply[]>, args: Record<string, unknown> = {}) {
  const launches: Launch[] = [];
  const cursor: Record<string, number> = {};
  const runs = {
    run(key: string, spec: Omit<Launch, "key">) {
      launches.push({ key, ...spec });
      const name = key.replace(/-r\d+$/, "");
      const i = cursor[name] ?? 0;
      cursor[name] = i + 1;
      const reply = script[name]?.[i] ?? round();
      if (reply === "throws") return Promise.reject(new Error("child died"));
      if (reply === "missing") return Promise.resolve({ ok: false, runId: key, error: "no output" });
      if (reply === "blocked") return Promise.resolve({ ok: true, runId: key, structuredOutput: { status: "blocked", findings: [], blockedReason: "no folder" } });
      return Promise.resolve({ ok: true, runId: key, structuredOutput: { status: "reviewed", findings: reply.findings } });
    },
  };
  const fullArgs = { reviewFolder: "/review", reviewers: Object.keys(script).map((name) => ({ name })), ...args };
  const result = await new AsyncFunction("args", "runs", source)(fullArgs, runs);
  return { result, launches };
}

test("a reviewer stops after two quiet rounds in a row", async () => {
  const { result } = await runLoop({ deep: [round(high()), round(), round()] });
  const r = result.reviewers[0];
  assert.equal(r.stop, "saturated");
  assert.equal(r.rounds, 3);
  assert.deepEqual(r.perRound.map((x: { kind: string }) => x.kind), ["productive", "quiet", "quiet"]);
});

test("a round with only minor findings is quiet", async () => {
  const { result } = await runLoop({ deep: [round(low()), round(low("other"))] });
  assert.equal(result.reviewers[0].stop, "saturated");
  assert.equal(result.reviewers[0].rounds, 2);
});

test("a high finding resets the quiet streak", async () => {
  const { result } = await runLoop({ deep: [round(), round(high()), round(), round()] });
  const r = result.reviewers[0];
  assert.equal(r.rounds, 4);
  assert.equal(r.firstQuietRound, 1);
  assert.deepEqual(r.highAfterFirstQuiet, ["deep-1"]);
});

test("missing, failed and blocked rounds leave the streak unchanged", async () => {
  const { result } = await runLoop({ deep: [round(), "missing", "throws", round()] }, { maxMissingInARow: 3 });
  const r = result.reviewers[0];
  assert.deepEqual(r.perRound.map((x: { streakAfter: number }) => x.streakAfter), [1, 1, 1, 2]);
  assert.equal(r.stop, "saturated");
  const { result: blocked } = await runLoop({ deep: [round(), "blocked", round()] });
  assert.deepEqual(blocked.reviewers[0].perRound.map((x: { kind: string }) => x.kind), ["quiet", "missing", "quiet"]);
});

test("a reviewer that keeps failing stops as failing, not saturated", async () => {
  const { result } = await runLoop({ deep: ["missing", "throws", "missing", round()] });
  assert.equal(result.reviewers[0].stop, "failing");
  assert.equal(result.reviewers[0].rounds, 3);
});

test("the round cap stops a reviewer that never goes quiet", async () => {
  const many = Array.from({ length: 10 }, (_, i) => round(high(`bug ${i}`)));
  const { result } = await runLoop({ deep: many }, { maxRounds: 4 });
  assert.equal(result.reviewers[0].stop, "cap");
  assert.equal(result.reviewers[0].rounds, 4);
});

test("each reviewer loops on its own", async () => {
  const { result } = await runLoop({ a: [round(), round()], b: [round(high()), round(high("x")), round(), round()] });
  assert.deepEqual(result.reviewers.map((r: { rounds: number }) => r.rounds), [2, 4]);
});

test("the task carries only the folder, the round, the focus and the reviewer's own earlier findings", async () => {
  const { launches } = await runLoop({ a: [round(high("a-bug")), round(), round()], b: [round(high("b-bug")), round(), round()] });
  const a3 = launches.find((l) => l.key === "a-r3")!;
  assert.equal(a3.agent, "saturation-reviewer");
  assert.equal(a3.cwd, "/review");
  assert.match(a3.task, /a-1 \[major\] a-bug/);
  assert.doesNotMatch(a3.task, /b-bug/);
  const lines = a3.task.split("\n").filter((l) => l && !l.startsWith("- a-"));
  assert.deepEqual(lines, [
    "Review folder: /review",
    "Round 3 of your own review loop.",
    "Focus: the overall integrity of the change.",
    "Your findings from earlier rounds (do not report these again):",
  ]);
});

test("the loop refuses to start without a review folder", async () => {
  await assert.rejects(runLoop({ deep: [] }, { reviewFolder: undefined }), /reviewFolder is required/);
});
