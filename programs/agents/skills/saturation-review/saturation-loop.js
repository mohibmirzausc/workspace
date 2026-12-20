const LENSES = {
  logic: "Logic and completeness: does the change do all that CHANGE.md says, at every edge? Look for missing cases, wrong conditions, unhandled states, and missing or weak tests for core behaviour.",
  security: "Security: injection, path and symlink tricks, leaked secrets, unsafe defaults, sandbox or privilege escapes, and data that crosses a trust boundary without a check.",
  bugs: "Bug hunt: look anywhere in the changed code for any bug, with no fixed checklist. Try odd inputs, error paths, races and small probes.",
  "agent-use": "Agent ease of use: AI agents will use this change (commands, tools, prompts, docs, error messages, output). Find what would make an agent misuse it, get stuck, or misread a result: unclear names or docs, silent failures, errors that do not say what to do next. A major finding here is one that would likely make an agent do the wrong thing.",
};
const CHILD_LIMIT = 64;
const HIGH = new Set(["critical", "major"]);
const SEVERITIES = new Set(["critical", "major", "minor", "nit"]);
const maxMissingInARow = args.maxMissingInARow ?? 3;
const reviewFolder = args.reviewFolder;
const reason = args.reason;
const readToken = args.readToken;
const REVIEW_FOLDER_NAME = /^saturation-review\.[A-Za-z0-9]{6}$/;
const SHARED_PARTS = new Set(["src", ".pi", "memory", ".worktrees"]);
const askedReviewers = args.reviewers ?? Object.keys(LENSES).map((lens) => ({ name: lens, lens }));
if (!Array.isArray(askedReviewers) || askedReviewers.length === 0) {
  throw new Error("args.reviewers must be a non-empty list; leave it out to run the four lenses");
}
if (!askedReviewers.every((r) => r !== null && typeof r === "object" && !Array.isArray(r))) {
  throw new Error('each reviewer must be an object such as { name: "logic", lens: "logic" }');
}
const reviewers = askedReviewers.map((r) => ({
  ...r,
  quietRoundsToStop: r.quietRoundsToStop ?? args.quietRoundsToStop,
  maxRounds: r.maxRounds ?? args.maxRounds,
  model: r.model ?? args.model,
}));

const MODEL = /^[a-z0-9_-]+\/[A-Za-z0-9._-]+(?:[/:][A-Za-z0-9._-]+)*$/;
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

function thinkingTypo(model) {
  const suffix = /:([A-Za-z]+)$/.exec(model)?.[1]?.toLowerCase();
  if (!suffix || THINKING.includes(suffix)) return undefined;
  const prefixed = THINKING.find((level) => level.startsWith(suffix) || suffix.startsWith(level));
  if (prefixed && suffix.length >= 3) return prefixed;
  const [nearest] = THINKING.map((level) => [editDistance(suffix, level), level]).sort((a, b) => a[0] - b[0]);
  return nearest[0] <= 2 ? nearest[1] : undefined;
}

function checkModel(model, where) {
  const near = thinkingTypo(model);
  if (near) throw new Error(`${where}: ${model} ends in an unknown thinking level; did you mean :${near}? Levels: ${THINKING.join(", ")}`);
}

function isCount(n) {
  return Number.isInteger(n) && n >= 1;
}

function checkReviewFolder() {
  if (typeof reviewFolder !== "string" || reviewFolder === "") throw new Error("args.reviewFolder is required: the folder make-review-copy.sh printed");
  const parts = reviewFolder.split("/");
  const isCopy =
    reviewFolder.startsWith("/") &&
    !/[\n\r]/.test(reviewFolder) &&
    REVIEW_FOLDER_NAME.test(parts[parts.length - 1]) &&
    !parts.some((part) => part === ".." || SHARED_PARTS.has(part.toLowerCase()));
  if (!isCopy) throw new Error(`args.reviewFolder must be the absolute path make-review-copy.sh printed (…/saturation-review.XXXXXX, outside ~/src and ~/.pi); got ${JSON.stringify(reviewFolder)}`);
}

function checkArgs() {
  checkReviewFolder();
  if (typeof readToken !== "string" || !/^[0-9a-f]{16}$/.test(readToken)) {
    throw new Error("args.readToken is required: the content of READ-TOKEN in the review folder (cat <reviewFolder>/READ-TOKEN)");
  }
  if (!isCount(maxMissingInARow)) throw new Error("maxMissingInARow must be a whole number of at least 1");
  if (typeof reason !== "string" || reason.trim() === "") throw new Error("args.reason is required: say why you chose the model, quietRoundsToStop and maxRounds");
  const runK = args.quietRoundsToStop !== undefined || reviewers.some((r) => r.quietRoundsToStop === undefined);
  if (runK && !isCount(args.quietRoundsToStop)) {
    throw new Error("args.quietRoundsToStop (K) must be a whole number of at least 1: set it and args.maxRounds for the run (SKILL.md has a table of starting values)");
  }
  const runCap = args.maxRounds !== undefined || reviewers.some((r) => r.maxRounds === undefined);
  if (runCap && !isCount(args.maxRounds)) {
    throw new Error("args.maxRounds must be a whole number of at least 1: set it and args.quietRoundsToStop for the run (SKILL.md has a table of starting values)");
  }
  const runModel = args.model !== undefined || reviewers.some((r) => r.model === undefined);
  if (runModel && (typeof args.model !== "string" || !MODEL.test(args.model))) {
    throw new Error('args.model is required: the reviewers\' model as provider/id, optionally followed by a thinking level such as :low, for example "anthropic/claude-sonnet-5-5" (`pi --list-models` lists them; SKILL.md says how to choose)');
  }
  if (runModel) checkModel(args.model, "args.model");
  for (const r of reviewers) {
    if (typeof r.name !== "string" || !/^[A-Za-z0-9_-]+$/.test(r.name)) throw new Error("every reviewer needs a name made of letters, digits, - or _");
    if (typeof r.model !== "string" || !MODEL.test(r.model)) throw new Error(`reviewer ${r.name}: model must be provider/id, optionally followed by a thinking level such as :low, for example "anthropic/claude-haiku-5-5"`);
    checkModel(r.model, `reviewer ${r.name}`);
    if (r.lens !== undefined && !Object.hasOwn(LENSES, r.lens)) throw new Error(`unknown lens ${r.lens}; use one of ${Object.keys(LENSES).join(", ")}`);
    if (!isCount(r.quietRoundsToStop)) throw new Error(`reviewer ${r.name}: quietRoundsToStop must be a whole number of at least 1`);
    if (!isCount(r.maxRounds) || r.maxRounds < r.quietRoundsToStop) throw new Error(`reviewer ${r.name}: maxRounds must be a whole number of at least quietRoundsToStop`);
  }
  if (new Set(reviewers.map((r) => r.name)).size !== reviewers.length) throw new Error("reviewer names must be unique");
  const worst = reviewers.reduce((sum, r) => sum + r.maxRounds, 0);
  if (worst > CHILD_LIMIT) throw new Error(`the reviewers' maxRounds add up to ${worst}; pi-subagents starts at most ${CHILD_LIMIT} children per workflow; lower maxRounds (at most ${Math.floor(CHILD_LIMIT / reviewers.length)} each for ${reviewers.length} reviewers) or pass fewer reviewers`);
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
  required: ["status", "readToken", "findings"],
  properties: {
    status: { type: "string", enum: ["reviewed", "blocked"] },
    readToken: { type: "string", description: "the 16 hex digits in the READ-TOKEN file at the top of the review folder" },
    blockedReason: { type: "string" },
    findings: { type: "array", items: findingSchema },
  },
  anyOf: [
    { properties: { status: { const: "blocked" } } },
    { properties: { readToken: { type: "string", pattern: "^\\s*[0-9a-fA-F]{16}\\s*$" } } },
  ],
};

function earlierFindingsText(findings) {
  if (findings.length === 0) return "None: this is your first round.";
  return findings
    .map((f) => `- ${f.id} [${f.severity}] ${f.title} (${f.location}): ${f.issue}`)
    .join("\n");
}

function focusFor(reviewer) {
  const focus = typeof reviewer.focus === "string" ? reviewer.focus.trim() : "";
  if (focus) return focus;
  if (reviewer.lens !== undefined) return LENSES[reviewer.lens];
  return "the overall integrity of the change.";
}

function taskFor(reviewer, round, findings) {
  return [
    `Review folder (R in your instructions): ${reviewFolder}`,
    `Round ${round} of your own review loop.`,
    `Focus: ${focusFor(reviewer)}`,
    `Read ${reviewFolder}/READ-TOKEN in this round, and return its 16 hex digits as readToken.`,
    "",
    "Your findings from earlier rounds (do not report these again):",
    earlierFindingsText(findings),
  ].join("\n");
}

function isFinding(f) {
  return f !== null && typeof f === "object" && SEVERITIES.has(f.severity);
}

function missing(failure, discarded) {
  return { kind: "missing", findings: [], high: 0, failure, ...(discarded?.length ? { discarded } : {}) };
}

function classify(result) {
  const out = result && result.ok ? result.structuredOutput : undefined;
  if (!out) return missing(result?.error ?? "no structured output");
  if (out.status === "blocked") return missing(`blocked: ${out.blockedReason ?? "no reason given"}`);
  if (out.status !== "reviewed" || !Array.isArray(out.findings)) return missing("structured output without status reviewed and a findings list");
  if (String(out.readToken ?? "").trim().toLowerCase() !== readToken) {
    return missing(
      "wrong or no readToken: the reviewer did not return the content of READ-TOKEN, or args.readToken is not the content of <reviewFolder>/READ-TOKEN (check it when every reviewer fails this way)",
      out.findings,
    );
  }
  if (!out.findings.every(isFinding)) return missing("a finding is not an object with severity critical, major, minor or nit");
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
    failure: outcome.failure,
    ...(outcome.discarded ? { discarded: outcome.discarded } : {}),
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
    model: reviewer.model,
    quietRoundsToStop: reviewer.quietRoundsToStop,
    maxRounds: reviewer.maxRounds,
    stop,
    rounds: state.round,
    missingRounds: state.rounds.filter((r) => r.kind === "missing").length,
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
    (error) => loop(reviewer, nextState(reviewer, state, round, undefined, missing(String(error?.message ?? error)))),
  );
}

const start = { round: 0, streak: 0, missingInARow: 0, findings: [], rounds: [] };
const results = await Promise.all(reviewers.map((reviewer) => loop(reviewer, start)));
return { reason, reviewFolder, reviewers: results };
