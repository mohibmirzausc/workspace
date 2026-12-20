import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, relative } from "node:path";
import { RULE_IDS } from "./mutants/ignorers.mjs";

export type Ranges = Map<string, [number, number][]>;
export type MutantConfig = { test?: string; disable: string[]; rules?: string; timeoutMinutes: number; workers: number };
export type StrykerMutant = { id: string; mutatorName: string; replacement?: string; status: string; statusReason?: string; location: { start: { line: number; column: number }; end: { line: number; column: number } } };
export type StrykerReport = { files: Record<string, { source: string; mutants: StrykerMutant[] }> };
export type Shown = { id: string; file: string; start: number; end: number; mutator: string; original: string; replacement: string; survived: number; total: number; allSurvived: boolean };
export type MutantSummary = { tested: number; killed: number; survived: number; ignored: number; byMutator: Record<string, { killed: number; survived: number }>; ignoredByRule: Record<string, number>; shown: number; seconds?: number };
export type MutantReport = { errors: string[]; notes: string[]; shown: Shown[]; summary?: MutantSummary };
export type MutantRun = { root: string; ranges: Ranges; skip: (file: string) => boolean; env: NodeJS.ProcessEnv; config: MutantConfig; stateDir: string };

const CONFIG_KEYS = new Set(["test", "disable", "rules", "timeoutMinutes", "workers"]);
const MUTATED_FILE = /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/;
const TEST_FILE = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
const CAUGHT = new Set(["Killed", "Timeout", "CompileError", "RuntimeError"]);
const LIVE = new Set(["Survived", "NoCoverage"]);
const FIRST = new Set(["ConditionalExpression", "EqualityOperator", "LogicalOperator"]);
const SHOWN_TEXT_MAX = 80;
const OUTPUT_TAIL = 3;
const IGNORERS = join(import.meta.dirname, "mutants", "ignorers.mjs");
export const ANSWERS = ["killed", "changed", "not-useful"];
export const REASONS = ["equivalent", "message-text", "logging", "timing", "config", "cleanup", "hard-to-reach", "cosmetic", "other"];

const wholeNumber = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

export function readMutantConfig(value: unknown, label: string): MutantConfig {
  const out: MutantConfig = { disable: [], timeoutMinutes: 30, workers: 2 };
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

function mutantId(file: string, lineText: string, m: StrykerMutant, original: string): string {
  const key = [file, lineText.trim(), m.mutatorName, original, m.replacement ?? ""].join("\0");
  return `m${createHash("sha1").update(key).digest("hex").slice(0, 7)}`;
}

type Line = { line: number; live: StrykerMutant[]; total: number };

export function summarize(report: StrykerReport, root: string): { shown: Shown[]; summary: MutantSummary } {
  const summary: MutantSummary = { tested: 0, killed: 0, survived: 0, ignored: 0, byMutator: {}, ignoredByRule: {}, shown: 0 };
  const shown: Shown[] = [];
  for (const [name, data] of Object.entries(report.files ?? {})) {
    const file = isAbsolute(name) ? relative(root, name) : name;
    const lines = data.source.split("\n");
    const byLine = new Map<number, Line>();
    for (const m of data.mutants) {
      if (m.status === "Ignored") {
        summary.ignored++;
        const rule = (m.statusReason ?? "").split(":")[0] || "unknown";
        summary.ignoredByRule[rule] = (summary.ignoredByRule[rule] ?? 0) + 1;
        continue;
      }
      const caught = CAUGHT.has(m.status);
      if (!caught && !LIVE.has(m.status)) continue;
      summary.tested++;
      const per = (summary.byMutator[m.mutatorName] ??= { killed: 0, survived: 0 });
      if (caught) {
        summary.killed++;
        per.killed++;
      } else {
        summary.survived++;
        per.survived++;
      }
      const line = m.location.start.line;
      const entry = byLine.get(line) ?? { line, live: [], total: 0 };
      entry.total++;
      if (!caught) entry.live.push(m);
      byLine.set(line, entry);
    }
    const ordered = [...byLine.values()].sort((a, b) => a.line - b.line);
    const show = (group: Line[]) => {
      const live = group.flatMap((g) => g.live).sort((a, b) => rank(a.mutatorName) - rank(b.mutatorName) || a.location.start.line - b.location.start.line || a.location.start.column - b.location.start.column);
      const pick = live[0]!;
      const original = originalText(lines, pick);
      const total = group.reduce((n, g) => n + g.total, 0);
      shown.push({
        id: mutantId(file, lines[pick.location.start.line - 1] ?? "", pick, original),
        file,
        start: group[0]!.line,
        end: group.at(-1)!.line,
        mutator: pick.mutatorName,
        original: shorten(original),
        replacement: shorten(pick.replacement ?? ""),
        survived: live.length,
        total,
        allSurvived: live.length === total,
      });
    };
    let run: Line[] = [];
    for (const entry of ordered) {
      const all = entry.live.length === entry.total;
      if (all) {
        run.push(entry);
        continue;
      }
      if (run.length) show(run);
      run = [];
      if (entry.live.length) show([entry]);
    }
    if (run.length) show(run);
  }
  summary.shown = shown.length;
  return { shown, summary };
}

function mutateTargets(run: MutantRun): string[] {
  const out: string[] = [];
  for (const [file, spans] of [...run.ranges].sort(([a], [b]) => a.localeCompare(b))) {
    if (!MUTATED_FILE.test(file) || TEST_FILE.test(file) || run.skip(file) || !existsSync(join(run.root, file))) continue;
    for (const [a, b] of spans) out.push(`${file}:${a}-${b}`);
  }
  return out;
}

function takeLock(path: string): string | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return `could not take the lock ${path}: ${(e as Error).message}`;
      const pid = Number(readFileSync(path, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return `another mutation run is going (pid ${pid}); run it again when it ends`;
      unlinkSync(path);
    }
  }
  return `could not take the lock ${path}`;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function strykerConfig(run: MutantRun, mutate: string[], work: string, rulesFile: string | undefined) {
  return {
    testRunner: "command",
    commandRunner: { command: run.config.test },
    coverageAnalysis: "off",
    concurrency: run.config.workers,
    mutate,
    inPlace: false,
    disableTypeChecks: false,
    plugins: ["@stryker-mutator/*", IGNORERS, ...(rulesFile ? [rulesFile] : [])],
    ignorers: ["code-hygiene", ...(rulesFile ? ["repo"] : [])],
    reporters: ["json"],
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

function lastLines(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-OUTPUT_TAIL).join(" | ");
}

function runStryker(run: MutantRun, mutate: string[], rulesFile: string | undefined): { report?: StrykerReport; problem?: string; seconds: number } {
  const bin = run.env.CODE_HYGIENE_STRYKER;
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  if (!bin || !isAbsolute(bin)) return { problem: "CODE_HYGIENE_STRYKER is not set to an absolute path (the code-hygiene wrapper sets it; ask the user to run ~/src/workspace/install.sh)", seconds: 0 };
  const work = mkdtempSync(join(tmpdir(), "code-hygiene-mutants-"));
  try {
    const configPath = join(work, "stryker.config.json");
    writeFileSync(configPath, JSON.stringify(strykerConfig(run, mutate, work, rulesFile), null, 1));
    const limitMs = Number(run.env.CODE_HYGIENE_MUTANT_TIMEOUT_MS) || run.config.timeoutMinutes * 60_000;
    const { NODE_TEST_CONTEXT: _testContext, ...env } = run.env;
    const r = spawnSync(bin, ["run", configPath], { cwd: run.root, env: { ...env, CODE_HYGIENE_MUTANT_DISABLE: run.config.disable.join(",") }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: limitMs, detached: true });
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      killGroup(r.pid);
      return { problem: `Stryker took longer than ${limitMs / 1000} s and was stopped`, seconds: seconds() };
    }
    if (r.error) return { problem: `Stryker could not run: ${r.error.message}`, seconds: seconds() };
    if (r.status !== 0) return { problem: `Stryker exited with ${r.status ?? r.signal}: ${lastLines(`${r.stdout}\n${r.stderr}`)}`, seconds: seconds() };
    const reportPath = join(work, "report.json");
    if (!existsSync(reportPath)) return { problem: `Stryker wrote no report: ${lastLines(`${r.stdout}\n${r.stderr}`)}`, seconds: seconds() };
    return { report: JSON.parse(readFileSync(reportPath, "utf8")) as StrykerReport, seconds: seconds() };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const shownPath = (stateDir: string, root: string) => join(stateDir, "mutants", `${createHash("sha1").update(realpathSync(root)).digest("hex").slice(0, 12)}.json`);

export function runMutants(run: MutantRun): MutantReport {
  const notes: string[] = [];
  const notChecked = (why: string): MutantReport => ({ errors: [], notes: [`mutants not checked: ${why}`], shown: [] });
  let rulesFile: string | undefined;
  if (run.config.rules) {
    rulesFile = join(realpathSync(run.root), run.config.rules);
    if (!existsSync(rulesFile)) return { errors: [`.code-hygiene.json: mutants "rules" file ${run.config.rules} does not exist`], notes, shown: [] };
  }
  const mutate = mutateTargets(run);
  if (!mutate.length) return { errors: [], notes: ["mutants: no TypeScript or JavaScript lines changed"], shown: [] };
  if (!run.config.test) return notChecked('set "mutants": { "test": "<a fast test command>" } in .code-hygiene.json (the tests that cover the changed code; each mutant runs it once)');
  mkdirSync(run.stateDir, { recursive: true, mode: 0o700 });
  const lock = join(run.stateDir, "mutants.lock");
  const busy = takeLock(lock);
  if (busy) return notChecked(busy);
  try {
    const result = runStryker(run, mutate, rulesFile);
    if (result.problem || !result.report) return notChecked(result.problem ?? "no report");
    const { shown, summary } = summarize(result.report, run.root);
    summary.seconds = result.seconds;
    mkdirSync(join(run.stateDir, "mutants"), { recursive: true, mode: 0o700 });
    writeFileSync(shownPath(run.stateDir, run.root), JSON.stringify({ root: run.root, time: new Date().toISOString(), shown }), { mode: 0o600 });
    if (summary.tested >= 3 && !summary.killed) notes.push(`mutants: no mutant was caught. Check that "${run.config.test}" really runs the tests that cover the changed code: a command that runs no test passes for every mutant`);
    if (!summary.tested && !summary.ignored) notes.push("mutants: no mutant to test on the changed lines");
    else if (!summary.survived) notes.push(`mutants: all ${summary.tested} caught by the tests`);
    else notes.push(`mutants: ${summary.survived} of ${summary.tested} survived on changed lines; ${shown.length} to answer, one per line (code-hygiene answer <id> killed | changed | not-useful <reason> [--why "<text>"])`);
    if (summary.ignored) notes.push(`mutants: ${summary.ignored} skipped by rules (${Object.entries(summary.ignoredByRule).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k} ${n}`).join(", ")})`);
    notes.push(...shown.map(shownNote));
    return { errors: [], notes, shown, summary };
  } finally {
    rmSync(lock, { force: true });
  }
}

function shownNote(s: Shown): string {
  const change = `[${s.mutator}] \`${s.original}\` -> \`${s.replacement}\``;
  if (s.start !== s.end) return `mutant ${s.id}: ${s.file}:${s.start}-${s.end}: all ${s.total} mutants survived; no test seems to reach these lines. Example: ${change}`;
  const more = s.allSurvived && s.total > 1 ? ` (all ${s.total} mutants on this line survived)` : s.survived > 1 ? ` (${s.survived - 1} more survived on this line)` : "";
  return `mutant ${s.id}: ${s.file}:${s.start} ${change}${more}`;
}

export function mutantsVerdict(r: MutantReport): string {
  if (r.errors.length) return "code-hygiene mutants: not checked (see the error above)";
  if (!r.summary && r.notes.some((n) => n.startsWith("mutants not checked"))) return "code-hygiene mutants: not checked (see the note above)";
  return `code-hygiene mutants: ${r.shown.length} to answer (notes only; never fails)`;
}

export const MUTANTS_ADVICE =
  "Answer each mutant: killed (you added a test that fails with it), changed (it showed redundant or wrong code and you changed the code), or not-useful <reason> (a test for it would not improve the suite). A not-useful answer with a true reason is as good as a test.";

export type Answer = { record?: Record<string, unknown>; error?: string };

export function answerMutant(args: string[], root: string, stateDir: string): Answer {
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
  if (answer !== "not-useful" && words.length) return { error: usage };
  if (reason === "other" && !why?.trim()) return { error: `"other" needs --why "<text>"\n${usage}` };
  const path = shownPath(stateDir, root);
  const last = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { shown: Shown[] }) : { shown: [] };
  const mutant = last.shown.find((s) => s.id === id);
  if (!mutant) return { error: `no mutant ${id} in the last --mutants run of this repo (run code-hygiene --mutants --staged or --base again)` };
  return { record: { source: "code-hygiene answer", answer, ...(reason ? { reason } : {}), ...(why ? { why } : {}), mutant: { id: mutant.id, file: mutant.file, line: mutant.start, mutator: mutant.mutator, original: mutant.original, replacement: mutant.replacement } } };
}

type Tally = { useful: number; notUseful: number };

const percent = (part: number, whole: number) => `${String(Math.round((100 * part) / whole)).padStart(6)}%`;

function table(title: string, rows: [string, Tally][], perAgent: boolean): string[] {
  if (!rows.length) return [];
  const width = Math.max(...rows.map(([k]) => k.length), title.length);
  const head = perAgent ? "answers  not-useful  not-useful%" : " useful  not-useful  useful%";
  const row = ([k, t]: [string, Tally]) => {
    const all = t.useful + t.notUseful;
    const cells = perAgent ? [String(all).padStart(7), String(t.notUseful).padStart(10), percent(t.notUseful, all)] : [String(t.useful).padStart(7), String(t.notUseful).padStart(10), percent(t.useful, all)];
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
  if (byReason.size) out.push("not-useful reason  answers", ...sorted(byReason, (n) => n).map(([k, n]) => `${k.padEnd(17)}  ${n}`), "");
  if (byRule.size) out.push("rule  skipped mutants", ...sorted(byRule, (n) => n).map(([k, n]) => `${k}  ${n}`), "");
  return out.length ? out.join("\n").trimEnd() : "no mutant answers or mutation runs in the run log yet";
}
