const quietRoundsToStop = args.quietRoundsToStop ?? 2;
const maxRounds = args.maxRounds ?? 20;
const maxMissingInARow = args.maxMissingInARow ?? 3;
const reviewFolder = args.reviewFolder;
const reviewers = args.reviewers ?? [{ name: "deep" }];
const HIGH = new Set(["critical", "major"]);

if (!reviewFolder) throw new Error("args.reviewFolder is required");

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
    reviewer.focus ? `Focus: ${reviewer.focus}` : "Focus: the overall integrity of the change.",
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

function stopReason(state) {
  if (state.streak >= quietRoundsToStop) return "saturated";
  if (state.missingInARow >= maxMissingInARow) return "failing";
  if (state.round >= maxRounds) return "cap";
  return undefined;
}

function summary(reviewer, state, reason) {
  const firstQuiet = state.rounds.find((r) => r.kind === "quiet");
  const lateHigh = firstQuiet
    ? state.findings.filter((f) => f.round > firstQuiet.round && HIGH.has(f.severity)).map((f) => f.id)
    : [];
  return {
    reviewer: reviewer.name,
    stop: reason,
    rounds: state.round,
    firstQuietRound: firstQuiet ? firstQuiet.round : null,
    highAfterFirstQuiet: lateHigh,
    perRound: state.rounds,
    findings: state.findings,
  };
}

function loop(reviewer, state) {
  const reason = stopReason(state);
  if (reason) return summary(reviewer, state, reason);
  const round = state.round + 1;
  return runs
    .run(`${reviewer.name}-r${round}`, {
      agent: "saturation-reviewer",
      label: `${reviewer.name} round ${round}`,
      cwd: reviewFolder,
      model: reviewer.model,
      task: taskFor(reviewer, round, state.findings),
      outputSchema,
    })
    .then(
      (result) => loop(reviewer, nextState(reviewer, state, round, result, classify(result))),
      (error) => loop(reviewer, nextState(reviewer, state, round, undefined, { kind: "missing", findings: [], high: 0, reason: String(error?.message ?? error) })),
    );
}

const start = { round: 0, streak: 0, missingInARow: 0, findings: [], rounds: [] };
const results = await Promise.all(reviewers.map((reviewer) => loop(reviewer, start)));
return { quietRoundsToStop, maxRounds, reviewFolder, reviewers: results };
