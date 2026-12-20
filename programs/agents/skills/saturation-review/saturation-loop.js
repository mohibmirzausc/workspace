const LENSES = {
  logic: "Logic and completeness: does the change do all that CHANGE.md says, at every edge? Look for missing cases, wrong conditions, unhandled states, and missing or weak tests for core behaviour.",
  security: "Security: injection, path and symlink tricks, leaked secrets, unsafe defaults, sandbox or privilege escapes, and data that crosses a trust boundary without a check.",
  bugs: "Bug hunt: look anywhere in the changed code for any bug, with no fixed checklist. Try odd inputs, error paths, races and small probes.",
  "agent-use": "Agent ease of use: AI agents will use this change (commands, tools, prompts, docs, error messages, output). Find what would make an agent misuse it, get stuck, or misread a result: unclear names or docs, silent failures, errors that do not say what to do next. A major finding here is one that would likely make an agent do the wrong thing.",
};
const CHILD_LIMIT = 64;
const HIGH = new Set(["critical", "major"]);
const maxMissingInARow = args.maxMissingInARow ?? 3;
const reviewFolder = args.reviewFolder;
const reason = args.reason;
const reviewers = (args.reviewers ?? Object.keys(LENSES).map((lens) => ({ name: lens, lens }))).map((r) => ({
  ...r,
  quietRoundsToStop: r.quietRoundsToStop ?? args.quietRoundsToStop,
  maxRounds: r.maxRounds ?? args.maxRounds,
}));

function isCount(n) {
  return Number.isInteger(n) && n >= 1;
}

function checkArgs() {
  if (!reviewFolder) throw new Error("args.reviewFolder is required");
  if (!isCount(maxMissingInARow)) throw new Error("maxMissingInARow must be a whole number of at least 1");
  if (typeof reason !== "string" || reason.trim() === "") throw new Error("args.reason is required: say why you chose quietRoundsToStop and maxRounds");
  for (const r of reviewers) {
    if (!r.name) throw new Error("every reviewer needs a name");
    if (r.lens !== undefined && !LENSES[r.lens]) throw new Error(`unknown lens ${r.lens}; use one of ${Object.keys(LENSES).join(", ")}`);
    if (!isCount(r.quietRoundsToStop)) throw new Error(`reviewer ${r.name}: quietRoundsToStop must be a whole number of at least 1`);
    if (!isCount(r.maxRounds) || r.maxRounds < r.quietRoundsToStop) throw new Error(`reviewer ${r.name}: maxRounds must be a whole number of at least quietRoundsToStop`);
  }
  if (new Set(reviewers.map((r) => r.name)).size !== reviewers.length) throw new Error("reviewer names must be unique");
  const worst = reviewers.reduce((sum, r) => sum + r.maxRounds, 0);
  if (worst > CHILD_LIMIT) throw new Error(`the reviewers' maxRounds add up to ${worst}; pi-subagents starts at most ${CHILD_LIMIT} children per workflow`);
}

checkArgs();

const findingSchema = {
  type: "object",
  required: ["title", "severity", "location", "issue", "evidence"],
  properties: {
    title: { type: "string" },
    severity: { type: "string", enum: ["critical", "major", "minor", "nit"] },
    location: { type: "string" },
    issue: { type: "string" },
    evidence: { type: "string" },
    suggestedFix: { type: "string" },
  },
};

const outputSchema = {
  type: "object",
  required: ["status", "findings"],
  properties: {
    status: { type: "string", enum: ["reviewed", "blocked"] },
    blockedReason: { type: "string" },
    findings: { type: "array", items: findingSchema },
  },
};

function earlierFindingsText(findings) {
  if (findings.length === 0) return "None: this is your first round.";
  return findings
    .map((f) => `- ${f.id} [${f.severity}] ${f.title} (${f.location}): ${f.issue}`)
    .join("\n");
}

function taskFor(reviewer, round, findings) {
  return [
    `Review folder: ${reviewFolder}`,
    `Round ${round} of your own review loop.`,
    `Focus: ${reviewer.focus ?? LENSES[reviewer.lens] ?? "the overall integrity of the change."}`,
    "",
    "Your findings from earlier rounds (do not report these again):",
    earlierFindingsText(findings),
  ].join("\n");
}

function classify(result) {
  const out = result && result.ok ? result.structuredOutput : undefined;
  if (!out || out.status !== "reviewed" || !Array.isArray(out.findings)) {
    return { kind: "missing", findings: [], high: 0, reason: out?.blockedReason ?? result?.error ?? "no structured output" };
  }
  const high = out.findings.filter((f) => HIGH.has(f.severity)).length;
  return { kind: high === 0 ? "quiet" : "productive", findings: out.findings, high };
}

function nextState(reviewer, state, round, result, outcome) {
  const numbered = outcome.findings.map((f, i) => ({ ...f, id: `${reviewer.name}-${state.findings.length + i + 1}`, round }));
  const streak = outcome.kind === "missing" ? state.streak : outcome.kind === "quiet" ? state.streak + 1 : 0;
  const missingInARow = outcome.kind === "missing" ? state.missingInARow + 1 : 0;
  const record = {
    round,
    kind: outcome.kind,
    newFindings: outcome.findings.length,
    newHigh: outcome.high,
    streakAfter: streak,
    runId: result?.runId,
    reason: outcome.reason,
  };
  return {
    round,
    streak,
    missingInARow,
    findings: state.findings.concat(numbered),
    rounds: state.rounds.concat([record]),
  };
}

function stopReason(reviewer, state) {
  if (state.streak >= reviewer.quietRoundsToStop) return "saturated";
  if (state.missingInARow >= maxMissingInARow) return "failing";
  if (state.round >= reviewer.maxRounds) return "cap";
  return undefined;
}

function summary(reviewer, state, stop) {
  const firstQuiet = state.rounds.find((r) => r.kind === "quiet");
  const lateHigh = firstQuiet
    ? state.findings.filter((f) => f.round > firstQuiet.round && HIGH.has(f.severity)).map((f) => f.id)
    : [];
  return {
    reviewer: reviewer.name,
    lens: reviewer.lens ?? null,
    quietRoundsToStop: reviewer.quietRoundsToStop,
    maxRounds: reviewer.maxRounds,
    stop,
    rounds: state.round,
    firstQuietRound: firstQuiet ? firstQuiet.round : null,
    highAfterFirstQuiet: lateHigh,
    perRound: state.rounds,
    findings: state.findings,
  };
}

function launch(key, spec) {
  try {
    return Promise.resolve(runs.run(key, spec));
  } catch (error) {
    return Promise.reject(error);
  }
}

function loop(reviewer, state) {
  const stop = stopReason(reviewer, state);
  if (stop) return summary(reviewer, state, stop);
  const round = state.round + 1;
  return launch(`${reviewer.name}-r${round}`, {
    agent: "saturation-reviewer",
    label: `${reviewer.name} round ${round}`,
    cwd: reviewFolder,
    model: reviewer.model,
    task: taskFor(reviewer, round, state.findings),
    outputSchema,
  }).then(
    (result) => loop(reviewer, nextState(reviewer, state, round, result, classify(result))),
    (error) => loop(reviewer, nextState(reviewer, state, round, undefined, { kind: "missing", findings: [], high: 0, reason: String(error?.message ?? error) })),
  );
}

const start = { round: 0, streak: 0, missingInARow: 0, findings: [], rounds: [] };
const results = await Promise.all(reviewers.map((reviewer) => loop(reviewer, start)));
return { reason, reviewFolder, reviewers: results };
