import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, relative } from "node:path";
import { chooseMutators, KEEP_ORDER, OVER_BUDGET_EXIT } from "./mutants/budget.mjs";
import { RULE_IDS } from "./mutants/ignorers.mjs";

export type Ranges = Map<string, [number, number][]>;
export type MutantConfig = { test?: string; disable: string[]; rules?: string; timeoutMinutes: number; budgetMinutes: number; workers: number };
export type StrykerMutant = { id: string; mutatorName: string; replacement?: string; status: string; statusReason?: string; location: { start: { line: number; column: number }; end: { line: number; column: number } } };
export type StrykerReport = { files: Record<string, { source: string; mutants: StrykerMutant[] }> };
export type Shown = { id: string; file: string; start: number; end: number; mutator: string; original: string; replacement: string; survived: number; total: number; allSurvived: boolean; target: { line: number; endLine?: number; column?: number; span?: string; above?: string; copies?: number; twins?: number; text: string; original: string; replacement: string } };
export type KillCheck = { line: number; status: string; testRuns: number };
export type FileCounts = { tested: number; killed: number; survived: number; ignored: number };
export type MutantSummary = FileCounts & { byFile: Record<string, FileCounts>; byMutator: Record<string, { killed: number; survived: number }>; ignoredByRule: Record<string, number>; shown: number; hiddenByFile: Record<string, number>; seconds?: number; estimateSeconds?: number; notTested?: Record<string, number> };
export type MutantReport = { errors: string[]; notes: string[]; shown: Shown[]; summary?: MutantSummary };
export type MutantRun = { root: string; ranges: Ranges; skip: (file: string) => boolean; env: NodeJS.ProcessEnv; config: MutantConfig; stateDir: string };

const CONFIG_KEYS = new Set(["test", "disable", "rules", "timeoutMinutes", "budgetMinutes", "workers"]);
const MUTATED_FILE = /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/;
const TEST_FILE = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
const CAUGHT = new Set(["Killed", "Timeout", "CompileError", "RuntimeError"]);
const LIVE = new Set(["Survived", "NoCoverage"]);
const FIRST = new Set(["ConditionalExpression", "EqualityOperator", "LogicalOperator"]);
const SHOWN_TEXT_MAX = 80;
const SHOWN_PER_FILE = 7;
const OUTPUT_TAIL = 3;
const IGNORERS = join(import.meta.dirname, "mutants", "ignorers.mjs");
const BUDGET = join(import.meta.dirname, "mutants", "budget.mjs");
export const ANSWERS = ["killed", "changed", "not-useful"];
export const REASONS = ["equivalent", "message-text", "logging", "timing", "config", "cleanup", "hard-to-reach", "cosmetic", "other"];

const wholeNumber = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

export function readMutantConfig(value: unknown, label: string): MutantConfig {
  const out: MutantConfig = { disable: [], timeoutMinutes: 30, budgetMinutes: 10, workers: 2 };
  if (value === undefined) return out;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label}: "mutants" must be an object`);
  const data = value as Record<string, unknown>;
  const unknown = Object.keys(data).filter((k) => !CONFIG_KEYS.has(k));
  if (unknown.length) throw new Error(`${label}: mutants has unknown key ${unknown.join(", ")} (allowed: ${[...CONFIG_KEYS].join(", ")})`);
  if (data.test !== undefined) {
    if (typeof data.test !== "string" || !data.test.trim()) throw new Error(`${label}: mutants "test" must be a command, such as "node --test src/"`);
    out.test = data.test;
  }
  const disable = data.disable ?? [];
  if (!Array.isArray(disable) || !disable.every((x) => typeof x === "string")) throw new Error(`${label}: mutants "disable" must be a list of rule ids`);
  const wrong = disable.filter((x) => !RULE_IDS.includes(x));
  if (wrong.length) throw new Error(`${label}: mutants "disable" has unknown rule ${wrong.join(", ")} (rules: ${RULE_IDS.join(", ")})`);
  out.disable = disable;
  if (data.rules !== undefined) {
    const rules = data.rules;
    if (typeof rules !== "string" || !rules.trim() || isAbsolute(rules) || normalize(rules).split("/").includes("..")) throw new Error(`${label}: mutants "rules" must be a path inside the repo, such as "lint/mutants.mjs"`);
    out.rules = rules;
  }
  if (data.timeoutMinutes !== undefined) {
    if (!wholeNumber(data.timeoutMinutes, 1, 240)) throw new Error(`${label}: mutants "timeoutMinutes" must be a whole number from 1 to 240`);
    out.timeoutMinutes = data.timeoutMinutes as number;
  }
  if (data.budgetMinutes !== undefined) {
    if (!wholeNumber(data.budgetMinutes, 1, 240)) throw new Error(`${label}: mutants "budgetMinutes" must be a whole number from 1 to 240`);
    out.budgetMinutes = data.budgetMinutes as number;
  }
  if (data.workers !== undefined) {
    if (!wholeNumber(data.workers, 1, 4)) throw new Error(`${label}: mutants "workers" must be a whole number from 1 to 4`);
    out.workers = data.workers as number;
  }
  return out;
}

const rank = (mutator: string) => (FIRST.has(mutator) ? 0 : mutator === "BlockStatement" ? 1 : mutator === "StringLiteral" ? 3 : 2);
const shorten = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SHOWN_TEXT_MAX ? `${flat.slice(0, SHOWN_TEXT_MAX - 1)}…` : flat;
};

function originalText(lines: string[], m: StrykerMutant): string {
  const { start, end } = m.location;
  if (start.line === end.line) return lines[start.line - 1]?.slice(start.column - 1, end.column - 1) ?? "";
  return `${lines[start.line - 1]?.slice(start.column - 1) ?? ""}…`;
}

const indent = (line: string) => line.length - line.trimStart().length;

function spanText(lines: string[], m: StrykerMutant): string {
  const { start, end } = m.location;
  const part = lines.slice(start.line - 1, end.line);
  if (!part.length) return "";
  part[part.length - 1] = part.at(-1)!.slice(0, end.column - 1);
  part[0] = part[0]!.slice(start.column - 1);
  return flat(part.join("\n"));
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

function blockCopies(lines: string[], text: string, extra: number, span: string): number[] {
  const found: number[] = [];
  lines.forEach((l, i) => {
    if (l.trim() === text && flat(lines.slice(i, i + 1 + extra).join("\n")).includes(span)) found.push(i + 1);
  });
  return found;
}

const ABOVE_LINES = 3;

function linesAbove(lines: string[], line: number): string {
  return lines.slice(0, line - 1).map((l) => l.trim()).filter(Boolean).slice(-ABOVE_LINES).join("\n");
}

function mutantId(file: string, lineText: string, m: StrykerMutant, original: string, copy: number): string {
  const key = [file, lineText.trim(), m.mutatorName, original, m.replacement ?? "", ...(copy ? [String(copy)] : [])].join("\0");
  return `m${createHash("sha1").update(key).digest("hex").slice(0, 7)}`;
}

type Line = { line: number; live: StrykerMutant[]; total: number };

function count(summary: MutantSummary, inFile: FileCounts, byLine: Map<number, Line>, m: StrykerMutant) {
  if (m.status === "Ignored") {
    summary.ignored++;
    inFile.ignored++;
    const rule = (m.statusReason ?? "").split(":")[0] || "unknown";
    summary.ignoredByRule[rule] = (summary.ignoredByRule[rule] ?? 0) + 1;
    return;
  }
  const caught = CAUGHT.has(m.status);
  if (!caught && !LIVE.has(m.status)) return;
  summary.tested++;
  inFile.tested++;
  const per = (summary.byMutator[m.mutatorName] ??= { killed: 0, survived: 0 });
  if (caught) {
    summary.killed++;
    inFile.killed++;
    per.killed++;
  } else {
    summary.survived++;
    inFile.survived++;
    per.survived++;
  }
  const line = m.location.start.line;
  const entry = byLine.get(line) ?? { line, live: [], total: 0 };
  entry.total++;
  if (!caught) entry.live.push(m);
  byLine.set(line, entry);
}

function shownFor(file: string, lines: string[], group: Line[]): Shown {
  const live = group.flatMap((g) => g.live).sort((a, b) => rank(a.mutatorName) - rank(b.mutatorName) || a.location.start.line - b.location.start.line || a.location.start.column - b.location.start.column);
  const pick = live[0]!;
  const original = originalText(lines, pick);
  const total = group.reduce((n, g) => n + g.total, 0);
  const at = pick.location.start.line;
  const lineText = lines[at - 1] ?? "";
  const copy = lines.slice(0, at - 1).filter((l) => l.trim() === lineText.trim()).length;
  const span = spanText(lines, pick);
  const blocks = blockCopies(lines, lineText.trim(), pick.location.end.line - at, span);
  const above = linesAbove(lines, at);
  return {
    id: mutantId(file, lineText, pick, original, copy),
    file,
    start: group[0]!.line,
    end: group.at(-1)!.line,
    mutator: pick.mutatorName,
    original: shorten(original),
    replacement: shorten(pick.replacement ?? ""),
    survived: live.length,
    total,
    allSurvived: live.length === total,
    target: { line: at, endLine: pick.location.end.line, column: pick.location.start.column - indent(lineText), span, above, copies: blocks.length, twins: blocks.filter((l) => linesAbove(lines, l) === above).length, text: lineText.trim(), original, replacement: pick.replacement ?? "" },
  };
}

function groupLines(byLine: Map<number, Line>, spans: [number, number][] | undefined): Line[][] {
  const groups: Line[][] = [];
  const spanOf = (line: number) => (spans ? spans.findIndex(([a, b]) => line >= a && line <= b) : 0);
  let run: Line[] = [];
  for (const entry of [...byLine.values()].sort((a, b) => a.line - b.line)) {
    if (run.length && spanOf(entry.line) !== spanOf(run.at(-1)!.line)) {
      groups.push(run);
      run = [];
    }
    if (entry.live.length === entry.total) {
      run.push(entry);
      continue;
    }
    if (run.length) groups.push(run);
    run = [];
    if (entry.live.length) groups.push([entry]);
  }
  if (run.length) groups.push(run);
  return groups;
}

export function summarize(report: StrykerReport, root: string, ranges?: Ranges): { shown: Shown[]; summary: MutantSummary } {
  const summary: MutantSummary = { tested: 0, killed: 0, survived: 0, ignored: 0, byFile: {}, byMutator: {}, ignoredByRule: {}, shown: 0, hiddenByFile: {} };
  const shown: Shown[] = [];
  for (const [name, data] of Object.entries(report.files ?? {})) {
    const file = isAbsolute(name) ? relative(root, name) : name;
    if (ranges && !ranges.has(file)) continue;
    const lines = data.source.split("\n");
    const byLine = new Map<number, Line>();
    const counts: FileCounts = { tested: 0, killed: 0, survived: 0, ignored: 0 };
    for (const m of data.mutants) count(summary, counts, byLine, m);
    if (counts.tested || counts.ignored) summary.byFile[file] = counts;
    const inFile = groupLines(byLine, ranges?.get(file)).map((group) => shownFor(file, lines, group));
    const kept = [...inFile].sort((a, b) => rank(a.mutator) - rank(b.mutator) || a.start - b.start).slice(0, SHOWN_PER_FILE);
    if (inFile.length > kept.length) summary.hiddenByFile[file] = inFile.length - kept.length;
    shown.push(...kept.sort((a, b) => a.start - b.start));
  }
  summary.shown = shown.length;
  return { shown, summary };
}

const BRACE_LIST = /\{.*,.*\}/;

function mutateTargets(run: MutantRun): { mutate: string[]; unsupported: string[] } {
  const mutate: string[] = [];
  const unsupported: string[] = [];
  for (const [file, spans] of [...run.ranges].sort(([a], [b]) => a.localeCompare(b))) {
    if (!MUTATED_FILE.test(file) || TEST_FILE.test(file) || run.skip(file) || !existsSync(join(run.root, file))) continue;
    if (BRACE_LIST.test(file)) {
      unsupported.push(file);
      continue;
    }
    for (const [a, b] of spans) mutate.push(mutateEntry(file, a, b));
  }
  return { mutate, unsupported };
}

const globSafe = (file: string) => file.replace(/[[\]*?{}()]/g, "[$&]");
const mutateEntry = (file: string, a: number, b: number) => `${globSafe(file)}:${a}-${b}`;

const errno = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;

function lockHolder(path: string): { pid: number; expires?: number } | undefined {
  try {
    const [pid, expires] = readFileSync(path, "utf8").trim().split(/\s+/).map(Number);
    return { pid: pid ?? NaN, ...(expires !== undefined && Number.isFinite(expires) ? { expires } : {}) };
  } catch (e) {
    if (errno(e) === "ENOENT") return undefined;
    throw e;
  }
}

function tryLock(path: string, mine: string): string | undefined | "retry" {
  try {
    linkSync(mine, path);
    return undefined;
  } catch (e) {
    if (errno(e) !== "EEXIST") return `could not take the lock ${path}: ${(e as Error).message}`;
  }
  const holder = lockHolder(path);
  if (!holder) return "retry";
  const expired = holder.expires === undefined || Date.now() > holder.expires || holder.expires > Date.now() + MAX_HOLD_MS;
  if (Number.isInteger(holder.pid) && holder.pid > 0 && alive(holder.pid) && !expired) return `another mutation run is going (pid ${holder.pid}, lock ${path}); run it again when it ends`;
  try {
    unlinkSync(path);
  } catch (e) {
    if (errno(e) !== "ENOENT") return `could not remove the old lock ${path}: ${(e as Error).message}`;
  }
  return "retry";
}

function takeLock(path: string, holdMs: number): string | undefined {
  const mine = `${path}.${process.pid}`;
  try {
    writeFileSync(mine, `${process.pid} ${Date.now() + holdMs}`, { mode: 0o600 });
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = tryLock(path, mine);
      if (result !== "retry") return result;
    }
    return `could not take the lock ${path}`;
  } catch (e) {
    return `could not take the lock ${path}: ${(e as Error).message}; check that the state folder is writable (CODE_HYGIENE_STATE moves it), then run it again`;
  } finally {
    rmSync(mine, { force: true });
  }
}

function releaseLock(path: string) {
  try {
    if (lockHolder(path)?.pid === process.pid) rmSync(path, { force: true });
  } catch {
    return;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function strykerConfig(run: MutantRun, mutate: string[], work: string, rulesFile: string | undefined, exclude: string[]) {
  return {
    testRunner: "command",
    commandRunner: { command: run.config.test },
    coverageAnalysis: "off",
    concurrency: run.config.workers,
    mutate,
    inPlace: false,
    disableTypeChecks: false,
    plugins: ["@stryker-mutator/*", IGNORERS, BUDGET, ...(rulesFile ? [rulesFile] : [])],
    ignorers: ["code-hygiene", ...(rulesFile ? ["repo"] : [])],
    ...(exclude.length ? { mutator: { excludedMutations: exclude } } : {}),
    reporters: ["json", "code-hygiene-budget"],
    jsonReporter: { fileName: join(work, "report.json") },
    tempDirName: join(work, "sandbox"),
    cleanTempDir: true,
    logLevel: "warn",
    fileLogLevel: "off",
  };
}

function killGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    return;
  }
}

const WATCH_PARENT = 'p=$1; shift; ( while kill -0 "$p" 2>/dev/null; do sleep 1; done; kill -KILL 0 ) </dev/null >/dev/null 2>&1 & exec "$@"';

function runInGroup(command: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const r = spawnSync("/bin/sh", ["-c", WATCH_PARENT, "sh", String(process.pid), ...command], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL", detached: true });
  killGroup(r.pid);
  return r;
}

function lastLines(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-OUTPUT_TAIL).join(" | ");
}

type Plan = { testMs: number; byMutator: Record<string, number> };
type StrykerResult = { report?: StrykerReport; problem?: string; plan?: Plan; overBudget?: boolean };
type Attempt = { budgetMs?: number; exclude: string[]; limitMs: number; totalMs: number };

const childEnv = (env: NodeJS.ProcessEnv) => {
  const { NODE_TEST_CONTEXT: _testContext, CODE_HYGIENE_MUTANT_BUDGET_MS: _budget, ...rest } = env;
  return rest;
};

function runStryker(run: MutantRun, bin: string, mutate: string[], rulesFile: string | undefined, attempt: Attempt): StrykerResult {
  const work = mkdtempSync(join(tmpdir(), "code-hygiene-mutants-"));
  try {
    const configPath = join(work, "stryker.config.json");
    const planPath = join(work, "plan.json");
    writeFileSync(configPath, JSON.stringify(strykerConfig(run, mutate, work, rulesFile, attempt.exclude), null, 1));
    const env = childEnv(run.env);
    const budget = attempt.budgetMs ? { CODE_HYGIENE_MUTANT_BUDGET_MS: String(attempt.budgetMs) } : {};
    const strykerEnv = { ...env, ...budget, CODE_HYGIENE_MUTANT_DISABLE: run.config.disable.join(","), CODE_HYGIENE_MUTANT_PLAN: planPath, CODE_HYGIENE_MUTANT_WORKERS: String(run.config.workers) };
    const r = runInGroup([bin, "run", configPath], run.root, strykerEnv, attempt.limitMs);
    const plan = existsSync(planPath) ? (JSON.parse(readFileSync(planPath, "utf8")) as Plan) : undefined;
    if (errno(r.error) === "ETIMEDOUT") return { problem: `Stryker took longer than ${attempt.totalMs / 1000} s and was stopped` };
    if (r.error) return { problem: `Stryker could not run: ${r.error.message}` };
    if (r.status === OVER_BUDGET_EXIT && plan) return { plan, overBudget: true };
    if (r.status !== 0) return { problem: `Stryker exited with ${r.status ?? r.signal}: ${lastLines(`${r.stdout}\n${r.stderr}`)}` };
    const reportPath = join(work, "report.json");
    if (!existsSync(reportPath)) return { problem: `Stryker wrote no report: ${lastLines(`${r.stdout}\n${r.stderr}`)}` };
    return { report: JSON.parse(readFileSync(reportPath, "utf8")) as StrykerReport, ...(plan ? { plan } : {}) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const duration = (ms: number) => {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  const minutes = ms / 60_000;
  return minutes < 10 && !Number.isInteger(minutes) ? `${minutes.toFixed(1)} min` : `${Math.round(minutes)} min`;
};
const testRun = (plan: Plan, workers: number) => `one test run ${Math.round(plan.testMs / 100) / 10} s, ${workers} worker${workers === 1 ? "" : "s"}`;

type Budgeted = { result: StrykerResult; notes: string[]; estimateMs?: number; notTested?: Record<string, number> };

const NO_STRYKER = "CODE_HYGIENE_STRYKER is not set to an absolute path (the code-hygiene wrapper sets it; ask the user to run ~/src/workspace/install.sh)";
const strykerBin = (env: NodeJS.ProcessEnv) => (env.CODE_HYGIENE_STRYKER && isAbsolute(env.CODE_HYGIENE_STRYKER) ? env.CODE_HYGIENE_STRYKER : undefined);
const MAX_LIMIT_MS = 240 * 60_000;
const timeLimitMs = (run: MutantRun) => {
  const fromEnv = Number(run.env.CODE_HYGIENE_MUTANT_TIMEOUT_MS);
  return Math.min(fromEnv > 0 ? fromEnv : run.config.timeoutMinutes * 60_000, MAX_LIMIT_MS);
};

function runWithinBudget(run: MutantRun, mutate: string[], rulesFile: string | undefined): Budgeted | { problem: string } {
  const bin = strykerBin(run.env);
  if (!bin) return { problem: NO_STRYKER };
  const started = Date.now();
  const limitMs = timeLimitMs(run);
  const budgetMs = Number(run.env.CODE_HYGIENE_MUTANT_BUDGET_MS) || run.config.budgetMinutes * 60_000;
  const workers = run.config.workers;
  const first = runStryker(run, bin, mutate, rulesFile, { budgetMs, exclude: [], limitMs, totalMs: limitMs });
  if (!first.overBudget || !first.plan) {
    if (first.problem) return { problem: first.problem };
    const estimateMs = first.plan ? chooseMutators(first.plan.byMutator, first.plan.testMs, workers, 0).estimateMs : undefined;
    return { result: first, notes: [], ...(estimateMs !== undefined ? { estimateMs } : {}) };
  }
  const plan = first.plan;
  const choice = chooseMutators(plan.byMutator, plan.testMs, workers, budgetMs);
  const total = Object.values(plan.byMutator).reduce((a, b) => a + b, 0);
  if (!choice.keep.length) {
    const top = choice.drop[0]!;
    const topMs = chooseMutators({ [top]: plan.byMutator[top]! }, plan.testMs, workers, 0).estimateMs;
    return { problem: `even the ${plan.byMutator[top]} ${top} mutants would take about ${duration(topMs)} (${testRun(plan, workers)}), over the ${duration(budgetMs)} budget. Point mutants.test at fewer, faster tests, or ask the repo owner to raise mutants.budgetMinutes` };
  }
  const notTested = Object.fromEntries(choice.drop.map((m: string) => [m, plan.byMutator[m]!]));
  const note = `mutants: about ${duration(choice.estimateMs)} for ${total} mutants (${testRun(plan, workers)}) is over the ${duration(budgetMs)} budget (mutants.budgetMinutes); tested only ${choice.keep.join(", ")} (${choice.keptMutants} mutants, about ${duration(choice.keptMs)}); not tested: ${choice.drop.map((m: string) => `${m} ${plan.byMutator[m]}`).join(", ")}. This is expected; answer the mutants shown`;
  const second = runStryker(run, bin, mutate, rulesFile, { exclude: choice.drop, limitMs: Math.max(1000, limitMs - (Date.now() - started)), totalMs: limitMs });
  if (second.problem) return { problem: second.problem };
  return { result: second, notes: [note], estimateMs: choice.keptMs, notTested };
}

const shownPath = (stateDir: string, root: string) => join(stateDir, "mutants", `${createHash("sha1").update(realpathSync(root)).digest("hex").slice(0, 12)}.json`);

const LOCK_GRACE_MS = 60_000;
const MAX_HOLD_MS = 2 * MAX_LIMIT_MS + LOCK_GRACE_MS;

function withLock<T>(run: MutantRun, holdMs: number, onBusy: (why: string) => T, work: () => T): T {
  try {
    mkdirSync(run.stateDir, { recursive: true, mode: 0o700 });
  } catch (e) {
    return onBusy(`could not create the state folder ${run.stateDir}: ${(e as Error).message}; CODE_HYGIENE_STATE moves it`);
  }
  const lock = join(run.stateDir, "mutants.lock");
  const busy = takeLock(lock, holdMs + LOCK_GRACE_MS);
  if (busy) return onBusy(busy);
  try {
    return work();
  } finally {
    releaseLock(lock);
  }
}

const SHOWN_KEPT = 200;

function readShown(path: string): Shown[] {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { shown?: Shown[] };
    return Array.isArray(data.shown) ? data.shown : [];
  } catch {
    return [];
  }
}

function saveShown(run: MutantRun, shown: Shown[]) {
  const path = shownPath(run.stateDir, run.root);
  const ids = new Set(shown.map((s) => s.id));
  const earlier = readShown(path).filter((s) => !ids.has(s.id));
  mkdirSync(join(run.stateDir, "mutants"), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ root: run.root, time: new Date().toISOString(), shown: [...shown, ...earlier].slice(0, SHOWN_KEPT) }), { mode: 0o600 });
}

const rulesPath = (run: MutantRun) => (run.config.rules ? join(realpathSync(run.root), run.config.rules) : undefined);
const missingRules = (run: MutantRun) => `.code-hygiene.json: mutants "rules" file ${run.config.rules} does not exist`;
const NO_TEST = 'set "mutants": { "test": "<a fast test command>" } in .code-hygiene.json (the tests that cover the changed code; each mutant runs it once)';

function resultNotes(summary: MutantSummary, shown: Shown[], test: string): string[] {
  const notes: string[] = [];
  if (summary.tested >= 3 && !summary.killed) notes.push(`mutants: no mutant was caught. Check that "${test}" really runs the tests that cover the changed code: a command that runs no test passes for every mutant`);
  if (!summary.tested) notes.push(summary.ignored ? "mutants: every mutant on the changed lines was skipped by rules" : "mutants: no mutant to test on the changed lines");
  else if (!summary.survived) notes.push(`mutants: all ${summary.tested} caught by the tests`);
  else notes.push(`mutants: ${summary.survived} of ${summary.tested} survived on changed lines; ${shown.length} to answer, one per line (code-hygiene answer <id> killed | changed | not-useful <reason> [--why "<text>"])`);
  if (summary.ignored) notes.push(`mutants: ${summary.ignored} skipped by rules (${Object.entries(summary.ignoredByRule).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k} ${n}`).join(", ")})`);
  notes.push(...shown.map(shownNote));
  for (const [file, n] of Object.entries(summary.hiddenByFile)) notes.push(`mutants: ${n} more line${n === 1 ? "" : "s"} with survivors in ${file} ${n === 1 ? "is" : "are"} not shown (at most ${SHOWN_PER_FILE} per file, the most useful kinds first); you do not need to answer them`);
  return notes;
}

export function runMutants(run: MutantRun): MutantReport {
  const notChecked = (why: string): MutantReport => ({ errors: [], notes: [`mutants not checked: ${why}`], shown: [] });
  const rulesFile = rulesPath(run);
  if (rulesFile && !existsSync(rulesFile)) return { errors: [missingRules(run)], notes: [], shown: [] };
  const { mutate, unsupported } = mutateTargets(run);
  const skipped = unsupported.map((file) => `mutants not checked for ${file}: Stryker cannot take a line range for a file name with braces and a comma`);
  if (!mutate.length) return { errors: [], notes: skipped.length ? skipped : ["mutants: no TypeScript or JavaScript lines changed"], shown: [] };
  if (!run.config.test) return notChecked(NO_TEST);
  return withLock(run, timeLimitMs(run), notChecked, () => {
    const notes: string[] = [];
    const started = Date.now();
    const budgeted = runWithinBudget(run, mutate, rulesFile);
    if ("problem" in budgeted) return notChecked(budgeted.problem);
    if (!budgeted.result.report) return notChecked("no report");
    const { shown, summary } = summarize(budgeted.result.report, run.root, run.ranges);
    summary.seconds = Math.round((Date.now() - started) / 1000);
    if (budgeted.estimateMs !== undefined) summary.estimateSeconds = Math.round(budgeted.estimateMs / 1000);
    if (budgeted.notTested) summary.notTested = budgeted.notTested;
    notes.push(...skipped, ...budgeted.notes);
    saveShown(run, shown);
    notes.push(...resultNotes(summary, shown, run.config.test!));
    return { errors: [], notes, shown, summary };
  });
}

const RETRY = "if this mutant made you change the code, answer changed; otherwise run --mutants again: if it shows this mutant again, answer the id it gives; if it no longer shows it, your test already catches it and there is nothing to answer";

function linesNow(run: MutantRun, m: Shown): { lines: number[] } | { error: string } {
  const path = join(run.root, m.file);
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const { span, above, copies, twins } = m.target;
  if (!lines.some((l) => l.trim() === m.target.text)) return { error: `${m.file} no longer has the line \`${shorten(m.target.text)}\`; ${RETRY}` };
  if (span === undefined) return { error: `this id was saved by an older code-hygiene; ${RETRY}` };
  const extra = Math.max(0, (m.target.endLine ?? m.target.line) - m.target.line);
  const blocks = blockCopies(lines, m.target.text, extra, span);
  const code = `\`${shorten(span)}\``;
  if (!blocks.length) return { error: `${m.file} no longer has ${code}; ${RETRY}` };
  if (blocks.length === 1 && (above === undefined || copies === 1)) return { lines: blocks };
  if (above === undefined) return { error: `this id was saved by an older code-hygiene, and ${m.file} has ${blocks.length} copies of ${code}, so the shown one cannot be told apart; ${RETRY}` };
  const same = blocks.filter((l) => linesAbove(lines, l) === above);
  if (!same.length) return { error: `${m.file} has ${code} only where the lines just above it differ from when it was shown, so the shown one cannot be told apart; ${RETRY}` };
  if (same.length !== (twins ?? 1)) return { error: `${m.file} has ${same.length} ${same.length === 1 ? "copy" : "copies"} of ${code} with the same lines above it now (${twins ?? 1} when it was shown), so the shown one cannot be told apart; ${RETRY}` };
  return { lines: same };
}

function sameMutants(report: StrykerReport, run: MutantRun, m: Shown, candidates: number[]): { mutant?: StrykerMutant; line: number }[] {
  for (const [name, data] of Object.entries(report.files ?? {})) {
    if ((isAbsolute(name) ? relative(run.root, name) : name) !== m.file) continue;
    const lines = data.source.split("\n");
    const samePlace = (x: StrykerMutant, line: number) => x.location.start.line === line && (m.target.column === undefined || x.location.start.column - indent(lines[line - 1] ?? "") === m.target.column);
    const sameText = (x: StrykerMutant) => originalText(lines, x) === m.target.original && (m.target.span === undefined || spanText(lines, x) === m.target.span);
    const sameChange = (x: StrykerMutant) => x.mutatorName === m.mutator && (x.replacement ?? "") === m.target.replacement && sameText(x);
    return candidates.map((line) => ({ mutant: data.mutants.find((x) => samePlace(x, line) && sameChange(x)), line }));
  }
  return candidates.map((line) => ({ line }));
}

export function verifyKill(run: MutantRun, m: Shown): { checked?: KillCheck; error?: string } {
  const now = linesNow(run, m);
  if ("error" in now) return now;
  const candidates = now.lines;
  if (!run.config.test) return { error: `could not check: ${NO_TEST}` };
  const bin = strykerBin(run.env);
  if (!bin) return { error: `could not check: ${NO_STRYKER}` };
  const rulesFile = rulesPath(run);
  if (rulesFile && !existsSync(rulesFile)) return { error: missingRules(run) };
  return withLock(run, 2 * timeLimitMs(run), (busy) => ({ error: `could not check: ${busy}` }), () => {
    const limitMs = timeLimitMs(run);
    const tests = runInGroup(["/bin/sh", "-c", run.config.test!], run.root, childEnv(run.env), limitMs);
    if (tests.error) return { error: `could not check: the test command did not finish: ${tests.error.message}` };
    if (tests.status !== 0) return { error: `the tests fail on the current code (exit ${tests.status ?? tests.signal}); fix them, then answer killed. Run \`${run.config.test}\` to see the failure. Last lines: ${lastLines(`${tests.stdout}\n${tests.stderr}`)}` };
    const extra = Math.max(0, (m.target.endLine ?? m.target.line) - m.target.line);
    const entries = [...candidates].sort((a, b) => a - b).map((line) => mutateEntry(m.file, line, line + extra));
    const exclude = KEEP_ORDER.filter((kind: string) => kind !== m.mutator);
    const r = runStryker(run, bin, entries, rulesFile, { exclude, limitMs, totalMs: limitMs });
    if (r.problem || !r.report) return { error: `could not check: ${r.problem ?? "no report"}` };
    const all = sameMutants(r.report, run, m, candidates);
    const missing = all.filter((f) => !f.mutant).map((f) => f.line);
    if (missing.length) return { error: `Stryker made no such mutant in \`${shorten(m.target.span ?? m.target.text)}\` any more (checked ${m.file} line${missing.length === 1 ? "" : "s"} ${missing.join(", ")}); ${RETRY}` };
    const twins = all.length > 1 ? ` (one of ${all.length} identical copies that cannot be told apart, so each must be caught)` : "";
    const found = (all.find((f) => !CAUGHT.has(f.mutant!.status)) ?? all[0]!) as { mutant: StrykerMutant; line: number };
    const moved = found.line !== m.target.line ? ` (shown as line ${m.target.line}; the code moved)` : "";
    if (!CAUGHT.has(found.mutant.status)) return { error: `the mutant on ${m.file}:${found.line}${moved}${twins} still survives: no test in \`${run.config.test}\` fails with it. Check that your test is in that command and asserts the result this line affects. After 3 tries, answer not-useful <reason> (${found.mutant.status})` };
    return { checked: { line: found.line, status: found.mutant.status, testRuns: 2 } };
  });
}

function shownNote(s: Shown): string {
  const change = `[${s.mutator}] \`${s.original}\` -> \`${s.replacement}\``;
  if (s.start !== s.end) return `mutant ${s.id}: ${s.file}:${s.start}-${s.end}: all ${s.total} mutants survived; no test seems to reach these lines. Example on line ${s.target.line}: ${change}`;
  const more = s.allSurvived && s.total > 1 ? ` (all ${s.total} mutants on this line survived)` : s.survived > 1 ? ` (${s.survived - 1} more survived on this line)` : "";
  return `mutant ${s.id}: ${s.file}:${s.start} ${change}${more}`;
}

export function mutantsVerdict(r: MutantReport): string {
  if (r.errors.length) return "code-hygiene mutants: not checked (see the error above)";
  if (!r.summary && r.notes.some((n) => n.startsWith("mutants not checked"))) return "code-hygiene mutants: not checked (see the note above)";
  return `code-hygiene mutants: ${r.shown.length} to answer (notes only; never fails)`;
}

export const MUTANTS_ADVICE =
  "Answer each mutant: killed (you added a test that fails with it; code-hygiene checks this), changed (it showed redundant or wrong code and you changed the code), or not-useful <reason> (a test for it would not improve the suite). A not-useful answer with a true reason is as good as a test. A killing test must assert the behaviour the code should have, not only what it does now; if the current behaviour looks wrong, tell the user (or say so in the PR) instead of locking it in with a test. equivalent means no test through the code's normal inputs can tell the mutant apart: CLI arguments, files, environment settings, the output of external tools, and the parameters of an exported function, seen through a return value, a thrown error, a written file or printed text (replacing built-ins, mocking library methods, or looking at object keys that no code reads does not count; an exported function that the CLI never calls is hard-to-reach at most, not equivalent); give the reason with --why. After 3 tests that fail to kill a mutant, stop and answer not-useful with a reason.";

export type Answer = { record?: Record<string, unknown>; error?: string };

export function answerMutant(args: string[], root: string, stateDir: string, verify: (m: Shown) => { checked?: KillCheck; error?: string }): Answer {
  const usage = 'usage: code-hygiene answer <id> killed | changed | not-useful <reason> [--why "<text>"]';
  const [id, answer, ...rest] = args;
  if (!id || !answer) return { error: usage };
  let why: string | undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--why") {
      why = rest[i + 1];
      i++;
    } else words.push(rest[i]!);
  }
  if (!ANSWERS.includes(answer)) return { error: `answer must be killed, changed or not-useful\n${usage}` };
  const reason = words[0];
  if (answer === "not-useful" && (!reason || !REASONS.includes(reason))) return { error: `not-useful needs a reason: ${REASONS.join(", ")}\n${usage}` };
  if (words.length > (answer === "not-useful" ? 1 : 0)) return { error: `put the explanation in --why "<text>", not after the reason\n${usage}` };
  if (reason === "other" && !why?.trim()) return { error: `"other" needs --why "<text>"\n${usage}` };
  if (reason === "equivalent" && !why?.trim()) return { error: `"equivalent" needs --why "<one line: why no test through the code's normal inputs can tell the mutant from the original>"\n${usage}` };
  const mutant = readShown(shownPath(stateDir, root)).find((s) => s.id === id);
  if (!mutant) return { error: `no mutant ${id} in the saved mutants of this repo (run code-hygiene --mutants --staged or --base for current ids)` };
  const check = answer === "killed" ? verify(mutant) : {};
  if (check.error) return { error: check.error };
  return { record: { source: "code-hygiene answer", answer, ...(check.checked ? { checked: check.checked } : {}), ...(reason ? { reason } : {}), ...(why ? { why } : {}), mutant: { id: mutant.id, file: mutant.file, line: mutant.start, mutator: mutant.mutator, original: mutant.original, replacement: mutant.replacement } } };
}

type Tally = { useful: number; notUseful: number };

const percent = (part: number, whole: number, width: number) => `${String(Math.round((100 * part) / whole)).padStart(width - 1)}%`;

function table(title: string, rows: [string, Tally][], perAgent: boolean): string[] {
  if (!rows.length) return [];
  const width = Math.max(...rows.map(([k]) => k.length), title.length);
  const head = perAgent ? "answers  not-useful  not-useful%" : " useful  not-useful  useful%";
  const row = ([k, t]: [string, Tally]) => {
    const all = t.useful + t.notUseful;
    const cells = perAgent ? [String(all).padStart(7), String(t.notUseful).padStart(10), percent(t.notUseful, all, 11)] : [String(t.useful).padStart(7), String(t.notUseful).padStart(10), percent(t.useful, all, 7)];
    return `${k.padEnd(width)}  ${cells.join("  ")}`;
  };
  return [`${title.padEnd(width)}  ${head}`, ...rows.map(row), ""];
}

export function answersTable(lines: Record<string, unknown>[]): string {
  const byMutator = new Map<string, Tally>();
  const byAgent = new Map<string, Tally>();
  const byReason = new Map<string, number>();
  const byRule = new Map<string, number>();
  const add = (m: Map<string, Tally>, key: string, useful: boolean) => {
    const t = m.get(key) ?? { useful: 0, notUseful: 0 };
    if (useful) t.useful++;
    else t.notUseful++;
    m.set(key, t);
  };
  for (const l of lines) {
    if (l.source === "code-hygiene answer") {
      const useful = l.answer !== "not-useful";
      add(byMutator, String((l.mutant as { mutator?: string } | undefined)?.mutator ?? "unknown"), useful);
      add(byAgent, String(l.agent ?? "unknown"), useful);
      if (!useful) byReason.set(String(l.reason), (byReason.get(String(l.reason)) ?? 0) + 1);
    } else if (l.source === "code-hygiene" && l.mutants && typeof l.mutants === "object") {
      for (const [rule, n] of Object.entries((l.mutants as { ignoredByRule?: Record<string, number> }).ignoredByRule ?? {})) byRule.set(rule, (byRule.get(rule) ?? 0) + n);
    }
  }
  const sorted = <T>(m: Map<string, T>, size: (t: T) => number) => [...m].sort((a, b) => size(b[1]) - size(a[1]) || a[0].localeCompare(b[0]));
  const size = (t: Tally) => t.useful + t.notUseful;
  const out = [...table("mutator", sorted(byMutator, size), false), ...table("agent", sorted(byAgent, size), true)];
  const counts = (title: string, m: Map<string, number>) => {
    const width = Math.max(title.length, ...[...m.keys()].map((k) => k.length));
    return m.size ? [`${title.padEnd(width)}  count`, ...sorted(m, (n) => n).map(([k, n]) => `${k.padEnd(width)}  ${String(n).padStart(5)}`), ""] : [];
  };
  out.push(...counts("not-useful reason", byReason), ...counts("rule (skipped mutants)", byRule));
  return out.length ? out.join("\n").trimEnd() : "no mutant answers or mutation runs in the run log yet";
}
