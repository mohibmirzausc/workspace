import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Finding = { title: string; severity: string; location: string; issue: string; evidence: string };
const TOKEN = "0123456789abcdef";
type Reply = { findings: Finding[]; readToken?: string } | "missing" | "throws" | "blocked" | "throws-now";
type Launch = { key: string; agent: string; cwd: string; task: string; model?: string; outputSchema: { required: string[]; properties: Record<string, any> } };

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
      if (reply === "throws-now") throw new Error("launch refused");
      if (reply === "missing") return Promise.resolve({ ok: false, runId: key, error: "no output" });
      if (reply === "blocked") return Promise.resolve({ ok: true, runId: key, structuredOutput: { status: "blocked", readToken: TOKEN, findings: [], blockedReason: "no folder" } });
      return Promise.resolve({ ok: true, runId: key, structuredOutput: { status: "reviewed", readToken: reply.readToken ?? TOKEN, findings: reply.findings } });
    },
  };
  const fullArgs = { reviewFolder: "/var/folders/x/T/saturation-review.Ab12Cd", reason: "test", readToken: TOKEN, model: "anthropic/claude-sonnet-5-5", quietRoundsToStop: 2, maxRounds: 20, reviewers: Object.keys(script).map((name) => ({ name })), ...args };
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
  assert.equal(a3.cwd, "/var/folders/x/T/saturation-review.Ab12Cd");
  assert.equal(a3.model, "anthropic/claude-sonnet-5-5");
  assert.deepEqual(a3.outputSchema.required, ["status", "readToken", "findings"]);
  assert.doesNotMatch(a3.task, new RegExp(TOKEN));
  assert.equal(a3.outputSchema.properties.findings.items.properties.severity.enum.join(), "critical,major,minor,nit");
  assert.match(a3.task, /a-1 \[major\] a-bug/);
  assert.doesNotMatch(a3.task, /b-bug/);
  const lines = a3.task.split("\n").filter((l) => l && !l.startsWith("- a-"));
  assert.deepEqual(lines, [
    "Review folder (R in your instructions): /var/folders/x/T/saturation-review.Ab12Cd",
    "Round 3 of your own review loop.",
    "Focus: the overall integrity of the change.",
    "Read /var/folders/x/T/saturation-review.Ab12Cd/READ-TOKEN in this round, and return its 16 hex digits as readToken.",
    "Your findings from earlier rounds (do not report these again):",
  ]);
});

test("the output schema refuses a reviewed round without a 16-hex token, so the child is told to read it", async () => {
  const { launches } = await runLoop({ a: [round()] }, { maxRounds: 1, quietRoundsToStop: 1 });
  const schema = launches[0].outputSchema as unknown as { anyOf: { properties: Record<string, { const?: string; pattern?: string }> }[] };
  const pattern = new RegExp(schema.anyOf[1].properties.readToken.pattern!);
  assert.equal(schema.anyOf[0].properties.status.const, "blocked");
  for (const ok of [TOKEN, ` ${TOKEN.toUpperCase()}\n`]) assert.ok(pattern.test(ok), ok);
  for (const bad of ["", "nope", `${TOKEN}0`, TOKEN.slice(1)]) assert.ok(!pattern.test(bad), bad);
});

test("the loop refuses to start without a review folder", async () => {
  await assert.rejects(runLoop({ deep: [] }, { reviewFolder: undefined }), /reviewFolder is required/);
});

for (const [name, args, error] of [
  ["no reason", { reason: undefined }, /reason is required/],
  ["a blank reason", { reason: "  " }, /reason is required/],
  ["no quietRoundsToStop", { quietRoundsToStop: undefined }, /args\.quietRoundsToStop \(K\) must be .*SKILL\.md/],
  ["quietRoundsToStop 0", { quietRoundsToStop: 0 }, /args\.quietRoundsToStop \(K\) must be/],
  ["quietRoundsToStop 1.5", { quietRoundsToStop: 1.5 }, /args\.quietRoundsToStop \(K\) must be/],
  ["a reviewer K of 0", { quietRoundsToStop: undefined, reviewers: [{ name: "x", quietRoundsToStop: 0 }] }, /reviewer x: quietRoundsToStop must be/],
  ["no maxRounds", { maxRounds: undefined }, /args\.maxRounds must be .*SKILL\.md/],
  ["an empty reviewer list", { reviewers: [] }, /non-empty list; leave it out to run the four lenses/],
  ["reviewers that are not a list", { reviewers: { name: "a" } }, /non-empty list/],
  ["a lens inherited from Object", { reviewers: [{ name: "x", lens: "toString" }] }, /unknown lens toString/],
  ["a relative review folder", { reviewFolder: "~/review" }, /reviewFolder must be the absolute path/],
  ["a relative review folder with the right name", { reviewFolder: "var/saturation-review.Ab12Cd" }, /reviewFolder must be the absolute path/],
  ["a review folder under ~/src", { reviewFolder: "/Users/x/src/saturation-review.Ab12Cd" }, /reviewFolder must be/],
  ["a review folder with ..", { reviewFolder: "/tmp/../Users/x/saturation-review.Ab12Cd" }, /reviewFolder must be/],
  ["a review folder not made by make-review-copy.sh", { reviewFolder: "/tmp/review" }, /reviewFolder must be/],
  ["a review folder under ~/SRC", { reviewFolder: "/Users/x/SRC/saturation-review.Ab12Cd" }, /reviewFolder must be/],
  ["no read token", { readToken: undefined }, /args\.readToken is required: .*READ-TOKEN/],
  ["a read token that is not 16 hex digits", { readToken: "abc" }, /args\.readToken is required/],
  ["a run-level K that is a string", { quietRoundsToStop: "2" }, /args\.quietRoundsToStop \(K\) must be/],
  ["a run-level cap that is a string", { maxRounds: "8" }, /args\.maxRounds must be/],
  ["a reviewer that is a string", { reviewers: ["logic"] }, /each reviewer must be an object such as/],
  ["a reviewer name that is a number", { reviewers: [{ name: 1 }] }, /needs a name made of/],
  ["no model", { model: undefined }, /args\.model is required: .*pi --list-models/],
  ["a model without a provider", { model: "claude-sonnet-5-5" }, /args\.model is required/],
  ["a model with a space", { model: "anthropic/claude sonnet" }, /args\.model is required/],
  ["a model with an empty id", { model: "anthropic/" }, /args\.model is required/],
  ["a model with a trailing colon", { model: "anthropic/claude-sonnet-5-5:" }, /args\.model is required/],
  ["a misspelled thinking level", { model: "anthropic/claude-sonnet-5-5:hgih" }, /args\.model: .*unknown thinking level; did you mean :high\?/],
  ["a thinking level that is not one", { model: "anthropic/claude-sonnet-5-5:huge" }, /did you mean :high\?/],
  ["a shortened thinking level", { model: "anthropic/claude-sonnet-5-5:med" }, /did you mean :medium\?/],
  ["a misspelled level closer to one level than to another", { model: "anthropic/claude-sonnet-5-5:xhig" }, /did you mean :xhigh\?/],
  ["a reviewer model with a misspelled level", { reviewers: [{ name: "a", model: "anthropic/claude-haiku-5-5:medim" }] }, /reviewer a: .*did you mean :medium\?/],
  ["a run model given but not valid while every reviewer has one", { model: "x", reviewers: [{ name: "a", model: "anthropic/claude-haiku-5-5" }] }, /args\.model is required/],
  ["a reviewer model that is not valid", { reviewers: [{ name: "a", model: "haiku" }] }, /reviewer a: model must be provider\/id/],
  ["a review folder with a newline", { reviewFolder: "/tmp/x\n/saturation-review.Ab12Cd" }, /reviewFolder must be/],
  ["maxRounds below quietRoundsToStop", { quietRoundsToStop: 3, maxRounds: 2 }, /maxRounds must be/],
  ["an unknown lens", { reviewers: [{ name: "x", lens: "style" }] }, /unknown lens style/],
  ["an unknown countFrom", { countFrom: "nit" }, /countFrom must be "major" or "minor"/],
  ["a reviewer countFrom that is not one", { reviewers: [{ name: "a", countFrom: "high" }] }, /reviewer a: countFrom must be "major" or "minor"/],
  ["a severityRule that is not a boolean", { severityRule: "yes" }, /severityRule must be true or false/],
  ["a reviewer severityRule that is not a boolean", { reviewers: [{ name: "a", severityRule: 1 }] }, /reviewer a: severityRule must be true or false/],
  ["two reviewers with one name", { reviewers: [{ name: "x" }, { name: "x" }] }, /names must be unique/],
  ["more than 64 rounds in all", { reviewers: [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }], maxRounds: 17 }, /add up to 68.*at most 16 each for 4 reviewers/],
] as const) {
  test(`the loop refuses to start with ${name}`, async () => {
    await assert.rejects(runLoop({ deep: [] }, args), error);
  });
}

test("64 rounds in all is allowed", async () => {
  const { result } = await runLoop({ a: [], b: [], c: [], d: [] }, { maxRounds: 16, reviewers: ["a", "b", "c", "d"].map((name) => ({ name })) });
  assert.equal(result.reviewers.length, 4);
});

test("each reviewer may choose its own K and round cap", async () => {
  const { result } = await runLoop(
    { a: [round(), round(), round()], b: [round(high()), round(high("y")), round(high("z"))] },
    { reviewers: [{ name: "a", quietRoundsToStop: 3 }, { name: "b", maxRounds: 2 }] },
  );
  assert.deepEqual(result.reviewers.map((r: { stop: string; rounds: number }) => [r.stop, r.rounds]), [["saturated", 3], ["cap", 2]]);
  assert.equal(result.reason, "test");
});

test("with no reviewers named, the four lenses each loop on their own", async () => {
  const { result, launches } = await runLoop({}, { reviewers: undefined, maxRounds: 16 });
  assert.deepEqual(result.reviewers.map((r: { reviewer: string; lens: string }) => [r.reviewer, r.lens]), [
    ["logic", "logic"],
    ["security", "security"],
    ["bugs", "bugs"],
    ["agent-use", "agent-use"],
  ]);
  assert.match(launches.find((l) => l.key === "security-r1")!.task, /^Focus: Security:/m);
  assert.match(launches.find((l) => l.key === "agent-use-r1")!.task, /^Focus: Agent ease of use:/m);
});

test("the failing stop needs unusable rounds in a row", async () => {
  const { result } = await runLoop({ deep: ["missing", round(high()), "missing", "missing", round(), round()] });
  assert.equal(result.reviewers[0].stop, "saturated");
  assert.equal(result.reviewers[0].rounds, 6);
});

test("finding ids keep counting across rounds", async () => {
  const { result } = await runLoop({ deep: [round(high("a"), low("b")), round(high("c")), round(), round()] });
  assert.deepEqual(result.reviewers[0].findings.map((f: { id: string; round: number }) => [f.id, f.round]), [["deep-1", 1], ["deep-2", 1], ["deep-3", 2]]);
});

test("only high findings after the first quiet round count as late", async () => {
  const { result } = await runLoop({ deep: [round(high("early")), round(), round(low("late minor"), high("late")), round(), round()] });
  assert.deepEqual(result.reviewers[0].highAfterFirstQuiet, ["deep-3"]);
});

test("earlier findings in the task carry their location and issue", async () => {
  const { launches } = await runLoop({ deep: [round(high("x")), round(), round()] });
  assert.match(launches.find((l) => l.key === "deep-r2")!.task, /^- deep-1 \[major\] x \(a\.ts:1\): breaks$/m);
});

test("reaching K on the last allowed round is saturated, not the cap", async () => {
  const { result } = await runLoop({ deep: [round(high()), round(), round()] }, { maxRounds: 3 });
  assert.equal(result.reviewers[0].stop, "saturated");
});

test("a launch that throws at once is an unusable round, and other reviewers keep their results", async () => {
  const { result } = await runLoop({ a: ["throws-now", "throws-now", "throws-now"], b: [round(), round()] });
  assert.deepEqual(result.reviewers.map((r: { stop: string }) => r.stop), ["failing", "saturated"]);
  assert.match(result.reviewers[0].perRound[0].failure, /launch refused/);
});

test("maxMissingInARow must be at least 1", async () => {
  await assert.rejects(runLoop({ deep: [] }, { maxMissingInARow: 0 }), /maxMissingInARow must be/);
});

test("a round with only critical findings is productive", async () => {
  const { result } = await runLoop({ deep: [round({ ...high("c"), severity: "critical" }), round(), round()] });
  assert.deepEqual(result.reviewers[0].perRound.map((x: { kind: string }) => x.kind), ["productive", "quiet", "quiet"]);
});

test("focus wins over lens, and a blank focus falls back to the lens", async () => {
  const { launches } = await runLoop({}, { maxRounds: 2, quietRoundsToStop: 1, reviewers: [{ name: "a", lens: "security", focus: "Only the parser." }, { name: "b", lens: "security", focus: "  " }] });
  assert.match(launches.find((l) => l.key === "a-r1")!.task, /^Focus: Only the parser\.$/m);
  assert.match(launches.find((l) => l.key === "b-r1")!.task, /^Focus: Security:/m);
});

test("a reviewer's model wins over the run's model, and the result names each reviewer's model", async () => {
  const { launches, result } = await runLoop({}, { quietRoundsToStop: 1, maxRounds: 1, reviewers: [{ name: "a", model: "anthropic/claude-haiku-5-5:low" }, { name: "b" }] });
  assert.equal(launches.find((l) => l.key === "a-r1")!.model, "anthropic/claude-haiku-5-5:low");
  assert.equal(launches.find((l) => l.key === "b-r1")!.model, "anthropic/claude-sonnet-5-5");
  assert.deepEqual(result.reviewers.map((r: { model: string }) => r.model), ["anthropic/claude-haiku-5-5:low", "anthropic/claude-sonnet-5-5"]);
});

test("every reviewer having its own model makes the run's model optional", async () => {
  const { result } = await runLoop({}, { model: undefined, quietRoundsToStop: 1, maxRounds: 1, reviewers: [{ name: "a", model: "anthropic/claude-haiku-5-5" }] });
  assert.equal(result.reviewers[0].model, "anthropic/claude-haiku-5-5");
});

test("a malformed finding makes the round unusable without losing other reviewers", async () => {
  const { result } = await runLoop({ a: [{ findings: [null as unknown as Finding] }, round(), round()], b: [round(), round()] });
  assert.equal(result.reviewers[0].perRound[0].kind, "missing");
  assert.match(result.reviewers[0].perRound[0].failure, /not an object/);
  assert.equal(result.reviewers[1].stop, "saturated");
});

test("a round without the review folder's read token is unusable, never quiet", async () => {
  const { result } = await runLoop({ deep: [{ findings: [], readToken: "ffffffffffffffff" }, { findings: [], readToken: "" }, { findings: [] , readToken: "x" }] }, { maxRounds: 3 });
  const r = result.reviewers[0];
  assert.equal(r.stop, "failing");
  assert.equal(r.missingRounds, 3);
  assert.match(r.perRound[0].failure, /did not return the content of READ-TOKEN, or args\.readToken is not/);
  assert.equal(r.perRound[0].discarded, undefined);
});

test("a token with spaces or capitals still counts, and a wrong token keeps the round's findings aside", async () => {
  const { result } = await runLoop({ deep: [{ findings: [high()], readToken: ` ${TOKEN.toUpperCase()}\n` }, { findings: [high("lost")], readToken: "ffffffffffffffff" }, round(), round()] });
  const r = result.reviewers[0];
  assert.equal(r.perRound[0].kind, "productive");
  assert.equal(r.perRound[1].kind, "missing");
  assert.deepEqual(r.perRound[1].discarded.map((f: Finding) => f.title), ["lost"]);
  assert.equal(r.perRound[0].discarded, undefined);
  assert.deepEqual(r.findings.map((f: Finding) => f.title), ["bug"]);
});

for (const model of ["openrouter/anthropic/claude-sonnet-4", "openrouter/meta-llama/llama-3:free", "ollama/llama3:latest", "openrouter/x/y:beta", "anthropic/claude-sonnet-5-5:XHIGH", "ollama/llama3:8b", "google_vertex/gemini-2.5-pro", "anthropic/claude-haiku-5-5:low", "ollama/x:offline", "ollama/x:lowvram", "ollama/x:highspeed", "ollama/x:maximum"]) {
  test(`the model id ${model} is accepted`, async () => {
    const { launches } = await runLoop({}, { model, quietRoundsToStop: 1, maxRounds: 1, reviewers: [{ name: "a" }] });
    assert.equal(launches[0].model, model);
  });
}

test("a severity outside the schema makes the round unusable", async () => {
  const { result } = await runLoop({ deep: [round({ ...high(), severity: "high" }), round(), round()] });
  assert.equal(result.reviewers[0].perRound[0].kind, "missing");
  assert.match(result.reviewers[0].perRound[0].failure, /severity critical, major, minor or nit/);
});

test("a blocked round says it was blocked, with its reason or without one", async () => {
  const { result } = await runLoop({ deep: ["blocked", round(), round()] });
  assert.equal(result.reviewers[0].perRound[0].failure, "blocked: no folder");
});

test("missingRounds counts unusable rounds that were not in a row", async () => {
  const { result } = await runLoop({ deep: ["missing", round(), "missing", round(), round()] }, { maxRounds: 5 });
  assert.equal(result.reviewers[0].missingRounds, 2);
  assert.equal(result.reviewers[0].stop, "saturated");
});

test("with countFrom minor, a round with a minor finding is not quiet, and a nit-only round is", async () => {
  const nit: Finding = { ...low("style"), severity: "nit" };
  const { result } = await runLoop({ deep: [round(low()), round(nit), round()] }, { countFrom: "minor" });
  const r = result.reviewers[0];
  assert.equal(r.countFrom, "minor");
  assert.deepEqual(r.perRound.map((x: { kind: string }) => x.kind), ["productive", "quiet", "quiet"]);
  assert.deepEqual(r.perRound.map((x: { newCounted: number }) => x.newCounted), [1, 0, 0]);
  assert.equal(r.firstQuietRound, 2);
});

test("countFrom defaults to major, and the result says so", async () => {
  const { result } = await runLoop({ deep: [round(low()), round()] });
  assert.equal(result.reviewers[0].countFrom, "major");
  assert.equal(result.reviewers[0].stop, "saturated");
});

test("a reviewer's countFrom wins over the run's", async () => {
  const { result } = await runLoop({ a: [round(low()), round(), round()], b: [round(low()), round()] }, { countFrom: "minor", reviewers: [{ name: "a" }, { name: "b", countFrom: "major" }] });
  assert.deepEqual(result.reviewers.map((r: { countFrom: string; rounds: number }) => [r.countFrom, r.rounds]), [["minor", 3], ["major", 2]]);
});

test("countedAfterFirstQuiet lists findings at or above countFrom after the first quiet round", async () => {
  const { result } = await runLoop({ deep: [round(), round(low("late")), round(), round()] });
  const r = result.reviewers[0];
  assert.deepEqual(r.countedAfterFirstQuiet, []);
  assert.deepEqual(r.minorAfterFirstQuiet, ["deep-1"]);
});

test("severityRule puts the concrete severity rule in the task, and leaving it out keeps the task without it", async () => {
  const { launches, result } = await runLoop({ a: [round()], b: [round()] }, { maxRounds: 1, quietRoundsToStop: 1, severityRule: true, reviewers: [{ name: "a" }, { name: "b", severityRule: false }] });
  const task = (name: string) => launches.find((l) => l.key === `${name}-r1`)!.task;
  assert.match(task("a"), /Severity rule for this run/);
  assert.match(task("a"), /major: any wrong behaviour that the change adds or makes more likely/);
  assert.doesNotMatch(task("b"), /Severity rule/);
  assert.deepEqual(result.reviewers.map((r: { severityRule: boolean }) => r.severityRule), [true, false]);
});
