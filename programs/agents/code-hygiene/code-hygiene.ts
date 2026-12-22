import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import { accessSync, appendFileSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative } from "node:path";
import { addedComments, MAX_BYTES, syntaxFor } from "../../pi/extensions/no-comments.ts";
import { answerMutant, answersTable, type KillCheck, type MutantConfig, type MutantReport, type MutantSummary, MUTANTS_ADVICE, mutantsVerdict, readMutantConfig, runMutants, verifyKill } from "./mutants.ts";

export type Mode = "full" | "staged" | "base";
export type Place = { file: string; start: number; end: number };
export type Finding = { layer: "global" | "repo" | "duplicates"; id: string; file: string; line: number; endLine?: number; other?: Place; message: string };
export type CopyPair = Place & { other: Place };
export type Smell = { id: string; file: string; start: number; end: number; message: string; other?: Place };
export type DeadFunc = { file: string; line: number; name: string };
export type LintIssue = { tool: Linter; file: string; line: number; code: string; level: string; message: string };
type Linter = "shellcheck" | "hadolint";
export type Details = { copies: CopyPair[]; smells: Smell[]; dead: DeadFunc[]; lint: LintIssue[] };
export type ReportCoverage = { checked: Record<string, string[]>; skipped: Record<string, string[]>; unchecked: string[] };
export type Report = { findings: Finding[]; errors: string[]; notes: string[]; base?: string; copies?: number; smells?: number; dead?: number; lint?: number; coverage?: ReportCoverage; details?: Details };
export type Options = { cwd: string; mode?: Mode; base?: string; env?: NodeJS.ProcessEnv; globalDir?: string; allSmells?: boolean; lintTimeoutMs?: number };

type Ranges = Map<string, [number, number][]>;
type Clone = { firstFile: { name: string; start: number; end: number }; secondFile: { name: string; start: number; end: number } };

const GLOBAL_DIR = import.meta.dirname;
const DEFAULT_BASE = "origin/main";
const OPT_OUT_FILE = ".code-hygiene.json";
const OPT_OUT_KEYS = new Set(["disable", "base", "ignore", "mutants"]);
const REF_NAME = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const FULL_NOTES_MAX = 10;
const CHANGE_SMELL_NOTES_MAX = 50;
const OPTIONAL_SMELLS = new Set(["return-statements", "file-complexity", "nested-control-flow"]);
const SHOWN_COMPLEXITY_MIN = 25;
const weaker = (x: Smell) => OPTIONAL_SMELLS.has(x.id) || (x.id === "function-complexity" && Number(/count = (\d+)/.exec(x.message)?.[1] ?? SHOWN_COMPLEXITY_MIN) < SHOWN_COMPLEXITY_MIN);
const SMELL_EXTS = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".py", ".rs", ".java", ".kt", ".rb", ".php", ".swift", ".scala", ".cs", ".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx"]);
const SMELL_FILE_MAX = 1024 * 1024;
const SMELL_TOTAL_MAX = 256 * 1024 * 1024;
const NO_NETWORK = "(version 1)(allow default)(deny network*)";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const NETWORK_TEST = 'const s = require("node:net").connect(9, "127.0.0.1"); s.on("error", (e) => console.log(e.code)); s.on("connect", () => { console.log("open"); s.destroy(); });';

function networkBlocked(): boolean {
  const r = spawnSync(process.execPath, ["-e", NETWORK_TEST], { encoding: "utf8", timeout: 5_000, env: {} });
  return r.stdout?.trim() === "EPERM";
}

function withoutNetwork(tool: string, bin: string, args: string[], opts: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string> | string {
  const r = spawnSync(SANDBOX_EXEC, ["-p", NO_NETWORK, bin, ...args], opts);
  if (r.status !== 71 || !/sandbox_apply/.test(r.stderr ?? "")) return r;
  if (networkBlocked()) return spawnSync(bin, args, opts);
  return `this shell is already sandboxed and its network is not shown to be blocked, so ${tool}'s no-network sandbox cannot start. Not a failure; nothing to do.`;
}
const JSCPD_KEYS = new Set(["path", "pattern", "ignore", "format", "formatsExts", "minTokens", "minLines", "maxLines", "maxSize", "threshold", "mode", "gitignore", "absolute", "ignorePattern", "noSymlinks", "skipLocal", "reporters", "silent", "output"]);
const JSCPD_LIMITS = { maxLines: 100000, maxSize: "10mb" };
const FILE_BATCH = 400;
const WHOLE_FILE: [number, number] = [1, Number.MAX_SAFE_INTEGER];
const GIT_DIFF = ["-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"];
const MISSING_TOOL = (tool: string) =>
  `${tool} not found on PATH. It comes from Nix (workspace home.nix). Do not install it with npm, npx or brew: ask the user to run ~/src/workspace/install.sh, and say in your report that code hygiene was not checked.`;
const HOW_TO_REACT =
  "Fix the code: reuse the existing helper or share one. Do not edit .code-hygiene.json, .jscpd.json, sgconfig.yml or lint rules to pass. If a finding looks wrong, tell the user.";

function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  const escapes: Record<string, string> = { n: "\n", t: "\t", '"': '"', "\\": "\\", a: "\x07", b: "\b", f: "\f", r: "\r", v: "\v" };
  const bytes: number[] = [];
  const body = path.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(...Buffer.from(escapes[next] ?? next));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

export function addedLines(diff: string): Ranges {
  const ranges: Ranges = new Map();
  let file: string | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("-")) oldLeft--;
      else if (line.startsWith("+")) newLeft--;
      else if (line.startsWith(" ")) {
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      file = undefined;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).replace(/\t$/, "");
      file = target === "/dev/null" ? undefined : unquote(target).replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
    const start = Number(hunk[2]);
    newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
    if (file === undefined || newLeft === 0) continue;
    ranges.set(file, [...(ranges.get(file) ?? []), [start, start + newLeft - 1]]);
  }
  return ranges;
}

const touches = (ranges: Ranges, file: string, start: number, end: number) =>
  (ranges.get(file) ?? []).some(([a, b]) => a <= end && start <= b);
const covers = (ranges: Ranges, file: string, start: number, end: number) =>
  (ranges.get(file) ?? []).some(([a, b]) => a <= start && end <= b);

class SetupError extends Error {}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === "ENOENT") throw new SetupError(MISSING_TOOL(cmd));
    throw new SetupError(`${cmd} ${args[0] ?? ""} could not run: ${r.error.message}`);
  }
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function git(args: string[], root: string, env: NodeJS.ProcessEnv): string {
  const r = run("git", args, root, env);
  if (r.status !== 0) throw new SetupError(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

function readJson(path: string, label: string): Record<string, unknown> {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("not a JSON object");
    return data as Record<string, unknown>;
  } catch (e) {
    throw new SetupError(`${label}: ${(e as Error).message}`);
  }
}

function checkKeys(data: Record<string, unknown>, allowed: Set<string>, label: string) {
  const unknown = Object.keys(data).filter((k) => !allowed.has(k));
  if (unknown.length) throw new SetupError(`${label}: unknown key ${unknown.join(", ")} (allowed: ${[...allowed].join(", ")})`);
}

type RepoConfig = { disabled: Set<string>; base?: string; ignore: string[]; mutants: MutantConfig };

const DOT = "\uE000";
const undot = (path: string) => path.split("/").map((seg) => (seg.startsWith(".") ? DOT + seg.slice(1) : seg)).join("/");
const ignoreRoot = (entry: string) => entry.replace(/\/\*\*$/, "").replace(/\/+$/, "");

function validIgnoreEntry(x: unknown): boolean {
  if (typeof x !== "string" || !x.trim() || /^[\s!/-]/.test(x) || /[,!]/.test(x)) return false;
  const segments = x.split("/");
  return !segments.includes("..") && segments[0] !== "." && !/^[*/]+$/.test(x);
}

function ignoredBy(entries: string[]): (file: string) => boolean {
  const patterns = entries.map((e) => undot(ignoreRoot(e)));
  return (file) => {
    const parts = undot(file).split("/");
    return parts.some((_, i) => {
      const path = parts.slice(0, i + 1).join("/");
      return patterns.some((p) => matchesGlob(path, p));
    });
  };
}

function readRepoConfig(root: string): RepoConfig {
  const path = join(root, OPT_OUT_FILE);
  if (!existsSync(path)) return { disabled: new Set(), ignore: [], mutants: readMutantConfig(undefined, OPT_OUT_FILE) };
  const data = readJson(path, OPT_OUT_FILE);
  checkKeys(data, OPT_OUT_KEYS, OPT_OUT_FILE);
  const disable = data.disable ?? [];
  if (!Array.isArray(disable) || !disable.every((x) => typeof x === "string")) throw new SetupError(`${OPT_OUT_FILE}: "disable" must be a list of rule ids`);
  const base = data.base;
  if (base !== undefined && (typeof base !== "string" || !REF_NAME.test(base) || base.includes("..") || base.endsWith("HEAD"))) {
    throw new SetupError(`${OPT_OUT_FILE}: "base" must be a branch or ref name such as "origin/develop", not HEAD`);
  }
  const ignore = data.ignore ?? [];
  if (!Array.isArray(ignore) || !ignore.every(validIgnoreEntry)) {
    throw new SetupError(`${OPT_OUT_FILE}: "ignore" must be a list of relative paths or globs, such as "agents/*/evidence" (no "!", "..", "." or "./", commas, a leading "/", "-" or space, or only wildcards)`);
  }
  let mutants: MutantConfig;
  try {
    mutants = readMutantConfig(data.mutants, OPT_OUT_FILE);
  } catch (e) {
    throw new SetupError((e as Error).message);
  }
  return { disabled: new Set(disable), base, ignore, mutants };
}

const span = (p: Place) => p.end - p.start;
const largestFirst = <T extends Place>(items: T[]) => [...items].sort((a, b) => span(b) - span(a));

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function copyNotes(clones: Clone[], rel: (name: string) => string, details: Details, more = "; --json lists all"): string[] {
  const place = (s: Clone["firstFile"]): Place => ({ file: rel(s.name), start: s.start, end: s.end });
  const pairs = clones.map((c) => ({ ...place(c.firstFile), other: place(c.secondFile) }));
  details.copies.push(...pairs);
  const at = (p: Place) => `${p.file}:${p.start}-${p.end}`;
  const notes = largestFirst(pairs)
    .slice(0, FULL_NOTES_MAX)
    .map((c) => `copy: ${at(c)} = ${at(c.other)}`);
  if (pairs.length > FULL_NOTES_MAX) notes.push(`and ${counted(pairs.length - FULL_NOTES_MAX, "more copy", "more copies")}${more}`);
  return notes;
}

function checkRepoSgconfig(path: string) {
  const text = readFileSync(path, "utf8");
  if (/^\s*customLanguages\s*:/m.test(text)) {
    throw new SetupError("sgconfig.yml in this repo sets customLanguages, which makes ast-grep load a native library from the repo. code-hygiene does not run that. Ask the user whether this repo is trusted.");
  }
}

const INSPECTED_FILE = /^sg: entity\|file\|(.*): language=[^,]*,appliedRuleCount=(\d+)$/;

type AstGrepRun = { root: string; env: NodeJS.ProcessEnv; ignore: string[]; cov: Coverage };

function astGrep(layer: "global" | "repo", config: string, files: string[] | undefined, { root, env, ignore, cov }: AstGrepRun): Finding[] {
  const batches: string[][] = [];
  if (files === undefined) batches.push(["."]);
  else for (let i = 0; i < files.length; i += FILE_BATCH) batches.push(files.slice(i, i + FILE_BATCH));
  const findings: Finding[] = [];
  for (const batch of batches) {
    const globs = files === undefined ? ignore.flatMap((g) => ["--globs", `!/${g}`]) : [];
    const r = run("ast-grep", ["scan", "-c", config, "--json=stream", "--inspect", "entity", ...globs, "--", ...batch], root, env);
    if (r.status !== 0 && r.status !== 1) throw new SetupError(`ast-grep scan (${layer} rules) failed: ${r.stderr.trim().split("\n").filter((l) => !l.startsWith("sg: ")).join("\n") || `exit ${r.status}`}`);
    cover(cov, "rules", r.stderr.split("\n").flatMap((l) => {
      const m = INSPECTED_FILE.exec(l);
      return m && m[2] !== "0" ? [m[1]!] : [];
    }));
    for (const l of r.stdout.split("\n")) {
      if (!l.trim()) continue;
      const m = JSON.parse(l) as { ruleId: string; file: string; message: string; range: { start: { line: number }; end: { line: number } } };
      findings.push({ layer, id: m.ruleId, file: m.file, line: m.range.start.line + 1, endLine: m.range.end.line + 1, message: m.message });
    }
  }
  return findings;
}

function stringList(value: unknown, label: string, key: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((x) => typeof x === "string")) throw new SetupError(`${label}: "${key}" must be a list of strings`);
  return value;
}

function jscpdSettings(root: string, globalDir: string): { settings: Record<string, unknown>; label: string } {
  const pkg = join(root, "package.json");
  if (existsSync(pkg) && "jscpd" in readJson(pkg, "package.json")) {
    throw new SetupError('package.json has a "jscpd" key. code-hygiene does not read it: move the settings to .jscpd.json.');
  }
  const repoConfig = join(root, ".jscpd.json");
  if (!existsSync(repoConfig)) return { settings: readJson(join(globalDir, "jscpd.json"), "global jscpd.json"), label: "the global default" };
  const settings = readJson(repoConfig, ".jscpd.json");
  checkKeys(settings, JSCPD_KEYS, ".jscpd.json");
  return { settings, label: ".jscpd.json" };
}

type JscpdReport = { duplicates: Clone[]; statistics: { total: { percentage: number; clones: number }; formats?: Record<string, { sources?: Record<string, unknown> }> } };
type CopyScan = { report?: JscpdReport; settings: Record<string, unknown>; label: string };

function scanCopies(root: string, globalDir: string, env: NodeJS.ProcessEnv, skip: string[]): CopyScan {
  const { settings, label } = jscpdSettings(root, globalDir);
  const out = mkdtempSync(join(tmpdir(), "code-hygiene-jscpd-"));
  try {
    const config = join(out, "config.json");
    const { path, ignore, ...rest } = settings;
    const paths = stringList(path, label, "path").map((p) => (isAbsolute(p) ? p : `./${p}`));
    const ignores = [...stringList(ignore, label, "ignore"), ...skip.flatMap((g) => [g, `${g}/**`])];
    if (ignores.some((p) => p.includes(","))) throw new SetupError(`${label}: an "ignore" entry has a comma, which jscpd reads as two patterns`);
    writeFileSync(config, JSON.stringify({ ...JSCPD_LIMITS, ...rest, output: out, reporters: ["json"], silent: true, absolute: false }));
    const args = ["--config", config, "--store", "", "--reporters", "json", "--output", out, "--silent"];
    if (ignores.length) args.push("--ignore", ignores.join(","));
    const r = run("jscpd", [...args, "--", ...(paths.length ? paths : ["."])], root, env);
    const reportPath = join(out, "jscpd-report.json");
    if (!existsSync(reportPath)) {
      if (r.status !== 0) throw new SetupError(`jscpd failed (exit ${r.status}): ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
      return { settings, label };
    }
    return { report: JSON.parse(readFileSync(reportPath, "utf8")) as JscpdReport, settings, label };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

const RUST_CFG_START = /^\s*#\[cfg\s*\(/;

function cfgTerms(list: string): string[] {
  const terms: string[] = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < list.length; k++) {
    const ch = list[k]!;
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      terms.push(list.slice(from, k).trim());
      from = k + 1;
    }
  }
  return [...terms, list.slice(from).trim()].filter(Boolean);
}

function onlyInTests(predicate: string): boolean {
  if (predicate === "test") return true;
  const call = /^(any|all)\s*\(([\s\S]*)\)$/.exec(predicate);
  if (!call) return false;
  const terms = cfgTerms(call[2]!);
  if (call[1] === "all") return terms.some(onlyInTests);
  return terms.includes("test") && terms.every((t) => t === "test" || /^feature\s*=\s*"[^"]*"$/.test(t));
}

function rustTestAttr(line: string): boolean {
  const start = RUST_CFG_START.exec(line);
  if (!start) return false;
  let depth = 1;
  for (let k = start[0].length; k < line.length; k++) {
    if (line[k] === "(") depth++;
    else if (line[k] === ")" && --depth === 0) return onlyInTests(line.slice(start[0].length, k).trim());
  }
  return false;
}
const RUST_RAW_STRING = /r(#*)"/y;
const RUST_CHAR = /'(?:\\(?:x[0-9a-fA-F]{2}|.)|[^\\'])'/uy;

function rustItemEnd(lines: string[], from: number): number | undefined {
  let depth = 0;
  let inString = false;
  let rawHashes: string | undefined;
  let comments = 0;
  for (let j = from; j < lines.length; j++) {
    const line = lines[j]!;
    for (let k = 0; k < line.length; k++) {
      const ch = line[k]!;
      if (inString) {
        if (rawHashes === undefined && ch === "\\") k++;
        else if (ch === '"' && line.startsWith(rawHashes ?? "", k + 1)) inString = false;
        continue;
      }
      if (comments > 0) {
        if (line.startsWith("*/", k)) [comments, k] = [comments - 1, k + 1];
        else if (line.startsWith("/*", k)) [comments, k] = [comments + 1, k + 1];
        continue;
      }
      if (line.startsWith("//", k)) break;
      if (line.startsWith("/*", k)) {
        [comments, k] = [1, k + 1];
        continue;
      }
      RUST_RAW_STRING.lastIndex = k;
      const raw = RUST_RAW_STRING.exec(line);
      if (raw) {
        [inString, rawHashes, k] = [true, raw[1]!, k + raw[0].length - 1];
        continue;
      }
      if (ch === '"') {
        [inString, rawHashes] = [true, undefined];
        continue;
      }
      if (ch === "'") {
        RUST_CHAR.lastIndex = k;
        const char = RUST_CHAR.exec(line);
        if (char) k += char[0].length - 1;
        continue;
      }
      if (ch === ";" && depth === 0) return j;
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) return j;
    }
  }
  return undefined;
}

export function rustTestRegions(lines: string[]): [number, number][] {
  const regions: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!rustTestAttr(lines[i]!)) continue;
    const end = rustItemEnd(lines, i);
    if (end === undefined) break;
    regions.push([i + 1, end + 1]);
    i = end;
  }
  return regions;
}

function rustTests(root: string): (file: string, start: number, end: number) => boolean {
  const cache = new Map<string, [number, number][]>();
  return (file, start, end) => {
    if (extname(file) !== ".rs") return false;
    if (!cache.has(file)) {
      const path = join(root, file);
      cache.set(file, existsSync(path) ? rustTestRegions(readFileSync(path, "utf8").split("\n")) : []);
    }
    return cache.get(file)!.some(([a, b]) => a <= start && end <= b);
  };
}

const relTo = (root: string) => (name: string) => (isAbsolute(name) ? relative(root, name) : name.replace(/^\.\//, ""));

function duplicates(scan: CopyScan, root: string, mode: Mode, ranges: Ranges | undefined, notes: string[], base: string, details: Details): Finding[] {
  const { settings, label } = scan;
  if (!scan.report) return [];
  const inTest = rustTests(root);
  const rel = relTo(root);
  const report = { ...scan.report, duplicates: scan.report.duplicates.filter((c) => !(inTest(rel(c.firstFile.name), c.firstFile.start, c.firstFile.end) && inTest(rel(c.secondFile.name), c.secondFile.start, c.secondFile.end))) };
  if (mode === "full") {
    const { percentage } = report.statistics.total;
    const clones = report.duplicates.length;
    const threshold = typeof settings.threshold === "number" ? settings.threshold : undefined;
    if (threshold !== undefined && percentage > threshold) {
      const all = scan.report.duplicates;
      const testOnly = all.length - clones;
      notes.push(...copyNotes(all, rel, details, ""));
      return [{ layer: "duplicates", id: "duplicate-threshold", file: ".", line: 0, message: `${all.length} copies${testOnly ? ` (${testOnly} between Rust test modules)` : ""}, ${percentage}% duplicated lines, over the threshold of ${threshold}% in ${label}. Run code-hygiene --base ${base} to see the copies your change added.` }];
    }
    if (clones > 0) {
      const n = `${clones} ${clones === 1 ? "copy" : "copies"} (${percentage}% duplicated lines)`;
      notes.push(threshold === undefined ? `jscpd: ${n}; no threshold set. Run code-hygiene --base ${base} to see copies your change added.` : `jscpd: ${n}, within the threshold of ${threshold}%`);
      notes.push(...copyNotes(report.duplicates, rel, details));
    }
    return [];
  }
  const findings: Finding[] = [];
  for (const c of report.duplicates) {
    const sides: Place[] = [c.firstFile, c.secondFile].map((s) => ({ file: rel(s.name), start: s.start, end: s.end }));
    for (const [i, side] of sides.entries()) {
      if (!ranges || !touches(ranges, side.file, side.start, side.end) || inTest(side.file, side.start, side.end)) continue;
      const other = sides[1 - i]!;
      findings.push({ layer: "duplicates", id: "duplicate", file: side.file, line: side.start, endLine: side.end, other, message: `lines ${side.start}-${side.end} copy ${other.file}:${other.start}-${other.end}; reuse it or share one helper` });
      break;
    }
  }
  return findings;
}

type SarifLocation = { physicalLocation?: { artifactLocation?: { uri?: string }; region?: { startLine?: number; endLine?: number } } };
type Sarif = { runs?: { results?: { ruleId?: string; message?: { text?: string }; locations?: SarifLocation[]; relatedLocations?: SarifLocation[] }[] }[] };

const decodeUri = (uri: string) => {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
};

function sarifPlace(loc: SarifLocation | undefined): Place | undefined {
  const uri = loc?.physicalLocation?.artifactLocation?.uri;
  const start = loc?.physicalLocation?.region?.startLine;
  if (!uri || !start) return undefined;
  return { file: decodeUri(uri), start, end: loc?.physicalLocation?.region?.endLine ?? start };
}

const copyScanned = (root: string, scan: CopyScan) => [...new Set(Object.values(scan.report?.statistics.formats ?? {}).flatMap((f) => Object.keys(f.sources ?? {}).map(relTo(root))))];

function copyExtensions(settings: Record<string, unknown>): Set<string> {
  const exts = settings.formatsExts;
  if (!exts || typeof exts !== "object") return new Set();
  return new Set(Object.values(exts).flatMap((v) => (Array.isArray(v) ? v.filter((e) => typeof e === "string").map((e) => `.${e}`) : [])));
}

function smellCandidates(root: string, scan: CopyScan, env: NodeJS.ProcessEnv): { file: string; size: number }[] {
  const tracked = new Set(git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root, env).split("\0").filter(Boolean));
  return copyScanned(root, scan)
    .filter((f) => tracked.has(f) && SMELL_EXTS.has(extname(f)))
    .flatMap((f) => {
      const st = lstatSync(join(root, f), { throwIfNoEntry: false });
      return st?.isFile() && st.size <= SMELL_FILE_MAX ? [{ file: f, size: st.size }] : [];
    })
    .sort((a, b) => a.file.localeCompare(b.file));
}

function runQlty(qlty: string, files: string[], root: string, git: string): Smell[] | string {
  const work = mkdtempSync(join(tmpdir(), "code-hygiene-qlty-"));
  try {
    const tree = join(work, "tree");
    for (const f of files) {
      mkdirSync(dirname(join(tree, f)), { recursive: true });
      copyFileSync(join(root, f), join(tree, f), constants.COPYFILE_FICLONE);
    }
    mkdirSync(join(tree, ".qlty"), { recursive: true });
    writeFileSync(join(tree, ".qlty", "qlty.toml"), 'config_version = "0"\nexclude_patterns = []\n');
    const home = join(work, "home");
    mkdirSync(home);
    const env = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: work, QLTY_TELEMETRY: "off" };
    const init = spawnSync(git, ["init", "-q"], { cwd: tree, env, encoding: "utf8" });
    if (init.status !== 0) return `git init failed: ${(init.stderr || "").trim()}`;
    const r = withoutNetwork("qlty", qlty, ["smells", "--all", "--sarif", "--no-upgrade-check"], { cwd: tree, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 120_000 });
    if (typeof r === "string") return r;
    if (r.error) return `could not run qlty: ${r.error.message}`;
    if (r.status !== 0) return `qlty exited ${r.status}: ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ")}`;
    const sarif = JSON.parse(r.stdout) as Sarif;
    return (sarif.runs?.[0]?.results ?? []).flatMap((x) => {
      const place = sarifPlace(x.locations?.[0]);
      if (!x.ruleId || !place) return [];
      const other = sarifPlace(x.relatedLocations?.[0]);
      return [{ id: x.ruleId.replace(/^qlty:/, ""), ...place, message: x.message?.text ?? "", ...(other ? { other } : {}) }];
    });
  } catch (e) {
    return `could not read qlty output: ${(e as Error).message}`;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function onPath(cmd: string, env: NodeJS.ProcessEnv): string {
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!isAbsolute(dir)) continue;
    try {
      accessSync(join(dir, cmd), constants.X_OK);
      return join(dir, cmd);
    } catch {}
  }
  return cmd;
}

function lineCount(path: string): number {
  const text = readFileSync(path, "utf8");
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function keepSmell(x: Smell, ranges: Ranges | undefined, root: string): boolean {
  if (x.id === "identical-code") return false;
  if (!ranges) return true;
  return x.id === "file-complexity" ? covers(ranges, x.file, 1, lineCount(join(root, x.file))) : touches(ranges, x.file, x.start, x.end);
}

function smellNotes({ root, ranges, env, notes, details, cov }: NoteContext, scan: () => CopyScan, allSmells: boolean): number | undefined {
  const notChecked = (why: string) => {
    notes.push(`qlty smells not checked: ${why}`);
    return undefined;
  };
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) return notChecked("qlty runs only inside the macOS no-network sandbox, which this machine does not have");
  const qlty = env.CODE_HYGIENE_QLTY;
  if (!qlty || !isAbsolute(qlty)) return notChecked("CODE_HYGIENE_QLTY is not set to an absolute path (the code-hygiene wrapper sets it)");
  let candidates: { file: string; size: number }[];
  try {
    candidates = smellCandidates(root, scan(), env);
  } catch (e) {
    if (e instanceof SetupError) return notChecked(`could not list the files: ${e.message}`);
    throw e;
  }
  const files = candidates.map((c) => c.file);
  const ran = () => {
    cover(cov, "smells", files);
    cov.skippable.set("smells", (f) => SMELL_EXTS.has(extname(f)));
  };
  if (!files.length && !ranges) notes.push("qlty smells: no files in scope (the copy check's files in a language qlty reads)");
  if (!files.length || (ranges && !files.some((f) => ranges.has(f)))) {
    ran();
    return 0;
  }
  const total = candidates.reduce((n, c) => n + c.size, 0);
  if (total > SMELL_TOTAL_MAX) return notChecked(`${files.length} files, ${Math.round(total / 1048576)} MB in scope, over the ${SMELL_TOTAL_MAX / 1048576} MB limit`);
  const result = runQlty(qlty, files, root, onPath("git", env));
  if (typeof result === "string") return notChecked(result);
  ran();
  const given = new Set(files);
  const inTest = rustTests(root);
  const relevant = result.filter((x) => given.has(x.file) && !inTest(x.file, x.start, x.end) && keepSmell(x, ranges, root));
  const hidden = allSmells ? 0 : relevant.filter(weaker).length;
  const kept = relevant
    .filter((x) => allSmells || !weaker(x))
    .sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start || a.id.localeCompare(b.id));
  const noteHidden = () => hidden && notes.push(`qlty smells: ${counted(hidden, "weaker smell", "weaker smells")} hidden (nesting, many returns, file complexity, function complexity under ${SHOWN_COMPLEXITY_MIN}; rarely worth acting on; --all-smells shows them)`);
  if (!kept.length) {
    noteHidden();
    return 0;
  }
  details.smells.push(...kept);
  if (!ranges) {
    const byRule = new Map<string, number>();
    for (const x of kept) byRule.set(x.id, (byRule.get(x.id) ?? 0) + 1);
    const fileCount = new Set(kept.map((x) => x.file)).size;
    const rules = [...byRule].sort(([a], [b]) => a.localeCompare(b)).map(([id, n]) => `${id} ${n}`).join(", ");
    notes.push(`qlty smells: ${kept.length} in ${fileCount} ${fileCount === 1 ? "file" : "files"} (${rules})`);
  }
  noteHidden();
  const where = (x: Smell) => (x.other ? ` = ${x.other.file}:${x.other.start}-${x.other.end}` : "");
  const max = ranges ? CHANGE_SMELL_NOTES_MAX : FULL_NOTES_MAX;
  const shown = ranges ? kept : largestFirst(kept);
  notes.push(...shown.slice(0, max).map((x) => `smell: ${x.file}:${x.start}-${x.end} [${x.id}] ${x.message}${where(x)}`));
  if (kept.length > max) notes.push(`and ${counted(kept.length - max, "more smell", "more smells")}; --json lists all`);
  return kept.length;
}

type Changes = { ranges: Ranges; from: string; diff: string[] };

function changedRanges(root: string, mode: Mode, ref: string, env: NodeJS.ProcessEnv, notes: string[]): Changes {
  if (mode === "staged") {
    const staged = git(["diff", "--cached", "--name-only", "-z"], root, env).split("\0").filter(Boolean);
    const unstaged = new Set(git(["diff", "--name-only", "-z"], root, env).split("\0").filter(Boolean));
    const both = staged.filter((f) => unstaged.has(f));
    if (both.length) throw new SetupError(`unstaged changes in ${both.slice(0, 5).join(", ")}${both.length > 5 ? " and more" : ""}. --staged reads the files on disk, so stage them (git add) or check with --base instead.`);
    return { ranges: addedLines(git([...GIT_DIFF, "--cached"], root, env)), from: "HEAD", diff: ["--cached"] };
  }
  const mb = run("git", ["merge-base", "--end-of-options", ref, "HEAD"], root, env);
  if (mb.status !== 0) throw new SetupError(`git merge-base ${ref} HEAD failed: ${mb.stderr.trim() || "no common commit"}`);
  const mergeBase = mb.stdout.trim();
  const head = git(["rev-parse", "HEAD"], root, env).trim();
  notes.push(`compared ${head.slice(0, 12)} (HEAD, plus uncommitted and untracked files) with ${mergeBase.slice(0, 12)}, where it meets ${ref}`);
  if (mergeBase === head) notes.push(`base ${ref} is at HEAD: only uncommitted lines were checked`);
  const ranges = addedLines(git([...GIT_DIFF, mergeBase], root, env));
  for (const f of git(["ls-files", "--others", "--exclude-standard", "-z"], root, env).split("\0").filter(Boolean)) ranges.set(f, [WHOLE_FILE]);
  return { ranges, from: mergeBase, diff: [mergeBase] };
}

const COMMENT_ADVICE =
  "New comments: remove them. Say it with names, small functions or tests, and put the why in the commit message or PR description. Do not delete or reword existing comments to pass; Python docstrings count as comments.";

function textAt(ref: string, file: string, root: string, env: NodeJS.ProcessEnv): string {
  return run("git", ["show", `${ref}:${file}`], root, env).stdout;
}

function renamedFrom(root: string, diff: string[], env: NodeJS.ProcessEnv): Map<string, string> {
  const parts = git(["-c", "core.quotePath=false", "diff", "-M", "--name-status", "-z", ...diff], root, env).split("\0");
  const renames = new Map<string, string>();
  for (let i = 0; i < parts.length - 2; i++) {
    if (!/^[RC]\d*$/.test(parts[i] ?? "")) continue;
    renames.set(parts[i + 2]!, parts[i + 1]!);
    i += 2;
  }
  return renames;
}

function commentLine(lines: string[], comment: string, free: (i: number) => boolean): number {
  const exact = lines.findIndex((l, i) => free(i) && (l.trim() === comment || l.trimEnd().endsWith(comment)));
  return exact >= 0 ? exact : lines.findIndex((l, i) => free(i) && l.includes(comment));
}

function newCommentFindings(root: string, changes: Changes, env: NodeJS.ProcessEnv, cov: Coverage): Finding[] {
  const findings: Finding[] = [];
  const renames = renamedFrom(root, changes.diff, env);
  for (const [file, added] of changes.ranges) {
    const st = lstatSync(join(root, file), { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > MAX_BYTES) continue;
    const after = readFileSync(join(root, file), "utf8");
    if (syntaxFor(file, after)) cover(cov, "comments", [file]);
    const lines = after.split("\n");
    const used = new Set<number>();
    for (const comment of addedComments(textAt(changes.from, renames.get(file) ?? file, root, env), after, file)) {
      const at = commentLine(lines, comment, (i) => !used.has(i) && touches(changes.ranges, file, i + 1, i + 1));
      if (at >= 0) used.add(at);
      findings.push({ layer: "global", id: "no-new-comments", file, line: at >= 0 ? at + 1 : (added[0]?.[0] ?? 1), message: `new comment: ${comment}` });
    }
  }
  return findings;
}

function dedupe(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const key = `${f.id}\0${f.file}\0${f.line}${f.id === "no-new-comments" ? `\0${f.message}` : ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const GO_NOT_CHECKED = /(^|\/)(vendor|testdata)\/|_test\.go$/;

type DeadcodeJson = { Name: string; Funcs: { Name: string; Position: { File: string; Line: number }; Generated: boolean }[] | null }[] | null;

function runDeadcode(deadcode: string, go: string, dir: string, env: NodeJS.ProcessEnv): DeadFunc[] | string {
  const passed = Object.fromEntries(["GOPATH", "GOMODCACHE", "GOCACHE"].flatMap((k) => (env[k] ? [[k, env[k]]] : [])));
  const childEnv = { PATH: `${dirname(go)}:/usr/bin:/bin`, HOME: env.HOME ?? homedir(), GOPROXY: "off", GOENV: "off", GOTOOLCHAIN: "local", GOFLAGS: "", GOTELEMETRY: "off", ...passed };
  const r = withoutNetwork("deadcode", deadcode, ["-test", "-json", "./..."], { cwd: dir, env: childEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
  if (typeof r === "string") return r;
  if (r.error) return `could not run deadcode: ${r.error.message}`;
  const lines = (r.stderr || r.stdout).trim().split("\n");
  const first = lines[0] ?? "";
  const last = lines.at(-1) ?? "";
  if (r.status !== 0) return /no main packages/.test(last) ? "no main package or test to start from" : `deadcode exited ${r.status}: ${first === last ? last : `${first} … ${last}`}`;
  try {
    const packages = (JSON.parse(r.stdout) as DeadcodeJson) ?? [];
    return packages.flatMap((p) =>
      (p.Funcs ?? [])
        .filter((f) => !f.Generated && (p.Name === "main" || !/^\p{Lu}/u.test(f.Name.split(".").at(-1) ?? "")))
        .map((f) => ({ file: isAbsolute(f.Position.File) ? relative(dir, f.Position.File) : f.Position.File, line: f.Position.Line, name: f.Name })),
    );
  } catch (e) {
    return `could not read deadcode output: ${(e as Error).message}`;
  }
}

type NoteContext = { root: string; ranges: Ranges | undefined; env: NodeJS.ProcessEnv; notes: string[]; details: Details; cov: Coverage };

function goScope(ctx: NoteContext, skip: (f: string) => boolean): { goFiles: Set<string>; modules: string[] } {
  const tracked = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], ctx.root, ctx.env).split("\0").filter((f) => f && !GO_NOT_CHECKED.test(f) && !skip(f));
  return { goFiles: new Set(tracked.filter((f) => f.endsWith(".go"))), modules: tracked.filter((f) => basename(f) === "go.mod").map((f) => dirname(f)) };
}

function deadcodeTools(env: NodeJS.ProcessEnv): { deadcode: string; go: string } | string {
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) return "deadcode runs only inside the macOS no-network sandbox, which this machine does not have";
  const deadcode = env.CODE_HYGIENE_DEADCODE;
  if (!deadcode || !isAbsolute(deadcode)) return "CODE_HYGIENE_DEADCODE is not set to an absolute path (the code-hygiene wrapper sets it)";
  const go = onPath("go", env);
  return isAbsolute(go) ? { deadcode, go } : "go is not on PATH";
}

function noteDead(found: DeadFunc[], ranges: Ranges | undefined, notes: string[]) {
  const files = new Set(found.map((d) => d.file)).size;
  const what = counted(found.length, "unreachable function", "unreachable functions");
  notes.push(
    ranges
      ? `deadcode: ${what} in ${counted(files, "file you changed", "files you changed")} (delete those your change made dead, or call them if they should run)`
      : `deadcode: ${what} in ${counted(files, "file", "files")} (information: delete one only if your change made it dead or the user asks)`,
  );
  const max = ranges ? CHANGE_SMELL_NOTES_MAX : FULL_NOTES_MAX;
  notes.push(...found.slice(0, max).map((d) => `dead: ${d.file}:${d.line} ${d.name}`));
  if (found.length > max) notes.push(`and ${counted(found.length - max, "more dead function", "more dead functions")}; --json lists all`);
}

function deadcodeNotes(ctx: NoteContext, skip: (f: string) => boolean): number | undefined {
  const { goFiles, modules } = goScope(ctx, skip);
  const wanted = (f: string) => goFiles.has(f) && (!ctx.ranges || ctx.ranges.has(f));
  const owner = (f: string) => modules.filter((m) => m !== "." && f.startsWith(`${m}/`)).sort((a, b) => b.length - a.length)[0] ?? (modules.includes(".") ? "." : undefined);
  const toCheck = modules.filter((m) => [...goFiles].some((f) => owner(f) === m && wanted(f))).sort();
  if (!toCheck.length) return undefined;
  const tools = deadcodeTools(ctx.env);
  if (typeof tools === "string") {
    ctx.notes.push(`deadcode not checked: ${tools}`);
    return undefined;
  }
  const found: DeadFunc[] = [];
  let checked = 0;
  for (const m of toCheck) {
    const result = runDeadcode(tools.deadcode, tools.go, join(ctx.root, m), ctx.env);
    if (typeof result === "string") {
      ctx.notes.push(`deadcode not checked in ${m === "." ? "the repo root" : m}: ${result}`);
      continue;
    }
    checked++;
    cover(ctx.cov, "deadcode", [...goFiles].filter((f) => owner(f) === m));
    ctx.cov.skippable.set("deadcode", (f) => f.endsWith(".go"));
    found.push(...result.map((d) => ({ ...d, file: m === "." ? d.file : `${m}/${d.file}` })).filter((d) => wanted(d.file) && owner(d.file) === m));
  }
  found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  ctx.details.dead.push(...found);
  if (found.length) noteDead(found, ctx.ranges, ctx.notes);
  return checked ? found.length : undefined;
}

const SHELLS = new Set(["sh", "bash", "dash", "ksh"]);
const DOCKERFILE = /^(Dockerfile|Containerfile)(\.[^.]+)?$|.\.(Dockerfile|dockerfile)$/;
const NOT_A_DOCKERFILE = /\.(md|txt|rst|adoc|dockerignore|j2|tmpl|tpl|template|in|bak|orig|swp)$/i;
const LINT_BATCH = 100;
const LINT_TIMEOUT_MS = 30_000;
const SOURCE_RC_KEY = /^\s*(external-sources|source-path)\s*=/;

const isRegularFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

function firstLine(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(256);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "").split("\n")[0].replace(/\r$/, "");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function interpreter(path: string): string | undefined {
  const m = /^#!\s*(\S+)(.*)$/.exec(firstLine(path) ?? "");
  if (!m) return undefined;
  const words = [basename(m[1]), ...m[2].trim().split(/\s+/).filter(Boolean)];
  const name = words[0] === "env" ? words.slice(1).find((w) => !w.startsWith("-") && !w.includes("=")) : words[0];
  return name ? basename(name) : undefined;
}

function isShellScript(root: string, file: string): boolean {
  const named = /\.(sh|bash)$/.test(file);
  if (!named && extname(basename(file))) return false;
  const shell = interpreter(join(root, file));
  return named ? shell === undefined || SHELLS.has(shell) : shell !== undefined && SHELLS.has(shell);
}

const isDockerfile = (file: string) => DOCKERFILE.test(basename(file)) && !NOT_A_DOCKERFILE.test(file);

function shellcheckRc(root: string, work: string): { rc: string } | { error: string } {
  const rc = join(root, ".shellcheckrc");
  if (!isRegularFile(rc)) return { rc: "--norc" };
  let text: string;
  try {
    text = readFileSync(rc, "utf8");
  } catch (e) {
    return { error: `could not read .shellcheckrc: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}` };
  }
  const safe = join(work, "shellcheckrc");
  writeFileSync(safe, text.split("\n").filter((l) => !SOURCE_RC_KEY.test(l)).join("\n"));
  return { rc: `--rcfile=${safe}` };
}

const lintEnv = (env: NodeJS.ProcessEnv) => ({ PATH: "/usr/bin:/bin", LC_ALL: "en_US.UTF-8", HOME: "/var/empty", ...(env.LOCALE_ARCHIVE ? { LOCALE_ARCHIVE: env.LOCALE_ARCHIVE } : {}) });

type LintRun = { root: string; env: NodeJS.ProcessEnv; timeoutMs: number; rc: string };
type RawIssue = { file: string; line: number; code: string | number; level: string; message: string };

function lintArgs(tool: Linter, files: string[], rc: string): string[] {
  return tool === "shellcheck" ? ["-f", "json1", "-S", "warning", rc, "--", ...files] : ["-f", "json", "--no-fail", "--", ...files];
}

function runLinter(tool: Linter, bin: string, files: string[], lr: LintRun): LintIssue[] | string {
  const issues: LintIssue[] = [];
  for (let i = 0; i < files.length; i += LINT_BATCH) {
    const r = spawnSync(bin, lintArgs(tool, files.slice(i, i + LINT_BATCH), lr.rc), { cwd: lr.root, env: lintEnv(lr.env), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: lr.timeoutMs, killSignal: "SIGKILL" });
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return `${tool} took longer than ${lr.timeoutMs / 1000} s and was stopped`;
    if (r.error) return `${tool} could not run: ${r.error.message}`;
    const ok = tool === "shellcheck" ? r.status === 0 || r.status === 1 : r.status === 0;
    const errLines = (r.stderr ?? "").trim().split("\n").filter(Boolean);
    const why = errLines.length ? `: ${[...new Set([errLines[0], errLines.at(-1)!])].join(" ... ")}` : "";
    if (!ok) return `${tool} exited with ${r.status ?? r.signal}${why}`;
    try {
      const parsed = JSON.parse(r.stdout) as RawIssue[] | { comments: RawIssue[] };
      const raw = Array.isArray(parsed) ? parsed : parsed.comments;
      issues.push(...raw.filter((x) => x.level === "error" || x.level === "warning").map((x) => ({ tool, file: x.file, line: x.line, code: tool === "shellcheck" ? `SC${x.code}` : String(x.code), level: x.level, message: x.message.trim() })));
    } catch (e) {
      return `could not read ${tool} output: ${(e as Error).message}`;
    }
  }
  return issues;
}

function instructionEnd(lines: string[], line: number): number {
  let end = line;
  while (end < lines.length && /\\\s*$/.test(lines[end - 1])) end++;
  return end;
}

function noteLint(found: LintIssue[], ranges: Ranges | undefined, notes: string[]) {
  const files = new Set(found.map((x) => x.file)).size;
  const what = counted(found.length, "issue", "issues");
  notes.push(
    ranges
      ? `linters: ${what} in ${counted(files, "file you changed", "files you changed")} (fix those on lines you added)`
      : `linters: ${what} in ${counted(files, "file", "files")} (information: fix one only if you change that line or the user asks)`,
  );
  const max = ranges ? CHANGE_SMELL_NOTES_MAX : FULL_NOTES_MAX;
  notes.push(...found.slice(0, max).map((x) => `lint: ${x.file}:${x.line} [${x.code}] ${x.message}`));
  if (found.length > max) notes.push(`and ${counted(found.length - max, "more lint issue", "more lint issues")}; --json lists all`);
}

function lintFiles(tool: Linter, variable: string, files: string[], work: string, lr: Omit<LintRun, "rc">): LintIssue[] | string {
  const bin = lr.env[variable];
  if (!bin || !isAbsolute(bin)) return `${variable} is not set to an absolute path (the code-hygiene wrapper sets it)`;
  const rc = tool === "shellcheck" ? shellcheckRc(lr.root, work) : { rc: "" };
  return "error" in rc ? rc.error : runLinter(tool, bin, files, { ...lr, rc: rc.rc });
}

function lintNotes(ctx: NoteContext, skip: (f: string) => boolean, disabled: Set<string>, timeoutMs: number): number | undefined {
  const listed = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], ctx.root, ctx.env)
    .split("\0")
    .filter((f) => f && !skip(f) && (!ctx.ranges || ctx.ranges.has(f)) && isRegularFile(join(ctx.root, f)));
  const wanted: [Linter, string, (f: string) => boolean][] = [
    ["hadolint", "CODE_HYGIENE_HADOLINT", isDockerfile],
    ["shellcheck", "CODE_HYGIENE_SHELLCHECK", (f) => isShellScript(ctx.root, f)],
  ];
  const work = mkdtempSync(join(tmpdir(), "code-hygiene-lint-"));
  const lines = new Map<string, string[]>();
  const linesOf = (f: string) => lines.get(f) ?? lines.set(f, readFileSync(join(ctx.root, f), "utf8").split(/\r?\n/)).get(f)!;
  const end = (x: LintIssue) => (x.tool === "hadolint" ? instructionEnd(linesOf(x.file), x.line) : x.line);
  const found: LintIssue[] = [];
  let checked = 0;
  try {
    for (const [tool, variable, picks] of wanted) {
      if (disabled.has(tool)) continue;
      const files = listed.filter(picks);
      if (!files.length) continue;
      const result = lintFiles(tool, variable, files, work, { root: ctx.root, env: ctx.env, timeoutMs });
      if (typeof result === "string") {
        ctx.notes.push(`${tool} not checked: ${result}`);
        continue;
      }
      checked++;
      cover(ctx.cov, tool, files);
      found.push(...result.filter((x) => !ctx.ranges || touches(ctx.ranges, x.file, x.line, end(x))));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code));
  ctx.details.lint.push(...found);
  if (found.length) noteLint(found, ctx.ranges, ctx.notes);
  return checked ? found.length : undefined;
}

type Coverage = { checked: Map<string, Set<string>>; skippable: Map<string, (file: string) => boolean> };
const CHECKS = ["rules", "comments", "copies", "smells", "deadcode", "shellcheck", "hadolint"];
const COVERAGE_NAMES_MAX = 10;

function cover(cov: Coverage, check: string, files: Iterable<string>) {
  const set = cov.checked.get(check) ?? cov.checked.set(check, new Set()).get(check)!;
  for (const f of files) set.add(f);
}

function inRepo(root: string, env: NodeJS.ProcessEnv, skip: (f: string) => boolean): string[] {
  return git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root, env)
    .split("\0")
    .filter((f) => f && !skip(f) && isRegularFile(join(root, f)));
}

function coverageOf(cov: Coverage, scope: string[]): ReportCoverage {
  const files = [...new Set(scope)].sort();
  const perCheck = (pick: (check: string, file: string) => boolean) =>
    Object.fromEntries(CHECKS.flatMap((c) => {
      const chosen = files.filter((f) => pick(c, f));
      return chosen.length ? [[c, chosen]] : [];
    }));
  const read = (c: string, f: string) => cov.checked.get(c)?.has(f) ?? false;
  const checked = perCheck(read);
  const skipped = perCheck((c, f) => !read(c, f) && (cov.skippable.get(c)?.(f) ?? false));
  return { checked, skipped, unchecked: files.filter((f) => !CHECKS.some((c) => read(c, f))) };
}

function coverageNote(c: ReportCoverage, changed: boolean): string | undefined {
  const total = new Set([...Object.values(c.checked).flat(), ...c.unchecked]).size;
  if (!total) return undefined;
  const parts = CHECKS.filter((k) => c.checked[k] || c.skipped[k]).map((k) => `${k} ${c.checked[k]?.length ?? 0}${c.skipped[k] ? ` (${c.skipped[k].length} skipped by design)` : ""}`);
  const shown = changed ? c.unchecked.slice(0, COVERAGE_NAMES_MAX).join(", ") + (c.unchecked.length > COVERAGE_NAMES_MAX ? ` and ${c.unchecked.length - COVERAGE_NAMES_MAX} more` : "") : counted(c.unchecked.length, "file", "files");
  return `files checked: ${parts.length ? parts.join(", ") : "none"}${c.unchecked.length ? `; read by no check: ${shown}` : ""}`;
}

function noteCoverage(cov: Coverage, changed: string[] | undefined, at: { root: string; env: NodeJS.ProcessEnv; skip: (f: string) => boolean; notes: string[] }): ReportCoverage {
  const coverage = coverageOf(cov, changed ?? inRepo(at.root, at.env, at.skip));
  const note = coverageNote(coverage, changed !== undefined);
  if (note) at.notes.push(note);
  return coverage;
}

export function runHygiene(opts: Options): Report {
  const env = opts.env ?? process.env;
  const mode = opts.mode ?? "full";
  const globalDir = opts.globalDir ?? GLOBAL_DIR;
  const notes: string[] = [];
  const details: Details = { copies: [], smells: [], dead: [], lint: [] };
  let base: string | undefined;
  try {
    const top = run("git", ["rev-parse", "--show-toplevel"], opts.cwd, env);
    if (top.status !== 0) throw new SetupError(`${opts.cwd} is not inside a git repository`);
    const root = top.stdout.trim();
    const { disabled, base: repoBase, ignore } = readRepoConfig(root);
    const skip = ignoredBy(ignore);
    const skipGlobs = ignore.map(ignoreRoot);
    base = opts.base ?? repoBase ?? DEFAULT_BASE;
    const changes = mode === "full" ? undefined : changedRanges(root, mode, base, env, notes);
    const ranges = changes?.ranges;
    if (ranges) for (const f of [...ranges.keys()]) if (skip(f)) ranges.delete(f);
    const files = ranges ? [...ranges.keys()].filter((f) => existsSync(join(root, f))) : undefined;
    const repoSg = join(root, "sgconfig.yml");
    if (existsSync(repoSg)) checkRepoSgconfig(repoSg);

    const findings: Finding[] = [];
    const cov: Coverage = { checked: new Map(), skippable: new Map() };
    const sg = { root, env, ignore: skipGlobs, cov };
    if (!files || files.length) findings.push(...astGrep("global", join(globalDir, "sgconfig.yml"), files, sg).filter((f) => !disabled.has(f.id)));
    if (existsSync(repoSg)) {
      const t = run("ast-grep", ["test", "--skip-snapshot-tests"], root, env);
      if (t.status !== 0) throw new SetupError(`ast-grep test failed for the repo rules:\n${(t.stdout + t.stderr).trim().split("\n").slice(-15).join("\n")}`);
      if (!files || files.length) findings.push(...astGrep("repo", repoSg, files, sg));
    }
    if (changes && !disabled.has("no-new-comments")) findings.push(...newCommentFindings(root, changes, env, cov));
    let scan: CopyScan | undefined;
    if (!disabled.has("duplicates")) {
      scan = scanCopies(root, globalDir, env, skipGlobs);
      findings.push(...duplicates(scan, root, mode, ranges, notes, base, details));
      cover(cov, "copies", copyScanned(root, scan));
      const copyExts = copyExtensions(scan.settings);
      cov.skippable.set("copies", (f) => copyExts.has(extname(f)));
    }
    const dead = disabled.has("deadcode") ? undefined : deadcodeNotes({ root, ranges, env, notes, details, cov }, skip);
    const lint = lintNotes({ root, ranges, env, notes, details, cov }, skip, disabled, opts.lintTimeoutMs ?? LINT_TIMEOUT_MS);
    const smells = disabled.has("smells") ? undefined : smellNotes({ root, ranges, env, notes, details, cov }, () => scan ?? scanCopies(root, globalDir, env, skipGlobs), opts.allSmells ?? false);

    const kept = ranges ? findings.filter((f) => f.layer === "duplicates" || touches(ranges, f.file, f.line, f.endLine ?? f.line)) : findings;
    const sorted = dedupe(kept).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id));
    const copies = mode === "full" && scan ? details.copies.length : undefined;
    const coverage = noteCoverage(cov, files, { root, env, skip, notes });
    return { findings: sorted, errors: [], notes, coverage, ...(mode === "base" ? { base } : {}), ...(copies === undefined ? {} : { copies }), ...(smells === undefined ? {} : { smells }), ...(dead === undefined ? {} : { dead }), ...(lint === undefined ? {} : { lint }), details };
  } catch (e) {
    if (e instanceof SetupError) return mode === "base" && base ? { findings: [], errors: [e.message], notes, base } : { findings: [], errors: [e.message], notes };
    throw e;
  }
}

const printable = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

function byRule(findings: Finding[]): string {
  const perRule = new Map<string, number>();
  for (const f of findings) perRule.set(f.id, (perRule.get(f.id) ?? 0) + 1);
  return [...perRule].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id, k]) => `${k} ${id}`).join(", ");
}

function verdict(r: Report): string {
  if (r.errors.length) return "code-hygiene: not checked (see the error above)";
  const counts = [r.copies ? counted(r.copies, "copy", "copies") : "", r.smells ? counted(r.smells, "smell", "smells") : "", r.dead ? counted(r.dead, "dead function", "dead functions") : "", r.lint ? counted(r.lint, "lint issue", "lint issues") : ""].filter(Boolean);
  const n = r.findings.length;
  const summary = `${counted(n, "finding", "findings")}${n ? `: ${byRule(r.findings)}` : ""}${counts.length ? `; notes: ${counts.join(", ")}` : ""}`;
  return printable(`code-hygiene: ${n ? "FAIL" : "pass"} (${summary})`);
}

const COMMENT_FINDINGS_MAX = 50;
const findingLine = (f: Finding) => printable(`${f.file}:${f.line}: [${f.layer}/${f.id}] ${f.message}`);

function findingLines(findings: Finding[]): string[] {
  const comments = findings.filter((f) => f.id === "no-new-comments");
  const rest = comments.slice(COMMENT_FINDINGS_MAX);
  const files = new Set(rest.map((f) => f.file)).size;
  return [
    ...findings.filter((f) => f.id !== "no-new-comments").map(findingLine),
    ...comments.slice(0, COMMENT_FINDINGS_MAX).map(findingLine),
    ...(rest.length ? [`and ${counted(rest.length, "more new comment", "more new comments")} in ${counted(files, "file", "files")}; --json lists all`] : []),
  ];
}

export function formatReport(r: Report): string {
  const lines = [
    ...r.errors.map((e) => `error: ${e}`),
    ...findingLines(r.findings),
    ...r.notes.map((n) => `note: ${printable(n)}`),
  ];
  if (!r.errors.length && r.findings.some((f) => f.id !== "no-new-comments")) lines.push(HOW_TO_REACT);
  if (!r.errors.length && r.findings.some((f) => f.id === "no-new-comments")) lines.push(COMMENT_ADVICE);
  lines.push(verdict(r));
  return lines.join("\n");
}

type Run = { source: string; mode: Mode | null; base: string | null; exit: number; findings: number | null; smells?: number | null; allSmells?: boolean; dead?: number | null; lint?: number | null; mutants?: MutantSummary | null };

const absolute = (path: string | undefined) => (path && isAbsolute(path) ? path : undefined);

const stateHome = (env: NodeJS.ProcessEnv) => absolute(env.XDG_STATE_HOME) ?? join(absolute(env.HOME) ?? homedir(), ".local", "state");
const stateDir = (env: NodeJS.ProcessEnv) => absolute(env.CODE_HYGIENE_STATE) ?? join(stateHome(env), "code-hygiene");

function logPath(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CODE_HYGIENE_LOG === "off") return undefined;
  return absolute(env.CODE_HYGIENE_LOG) ?? join(stateHome(env), "code-hygiene", "runs.jsonl");
}

function identity(env: NodeJS.ProcessEnv) {
  return {
    harness: env.CLAUDECODE ? "claude" : env.PI_CODING_AGENT ? "pi" : null,
    agent: env.MEM_AGENT || null,
    session: (env.CLAUDECODE ? env.MEM_SESSION || env.CLAUDE_CODE_SESSION_ID : env.PI_SESSION_ID || env.MEM_SESSION) || null,
    parent: env.PI_SUBAGENT_PARENT_SESSION || null,
  };
}

function recordRun(run: Run | Record<string, unknown>, env: NodeJS.ProcessEnv = process.env) {
  try {
    const path = logPath(env);
    if (!path) return;
    const line = { time: new Date().toISOString(), ...run, cwd: process.cwd(), ...identity(env) };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, JSON.stringify(line) + "\n", { mode: 0o600 });
  } catch {
    return;
  }
}

function record(argv: string[], usage: string): number {
  let source: string | undefined;
  let exit: string | undefined;
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === "--source") source = argv[i + 1];
    else if (argv[i] === "--exit") exit = argv[i + 1];
    else source = exit = undefined;
  }
  if (!source || source.startsWith("--") || !exit || !/^\d+$/.test(exit)) {
    console.error(usage);
    return 2;
  }
  recordRun({ source, mode: null, base: null, exit: Number(exit), findings: null });
  return 0;
}

function gitRoot(cwd: string, env: NodeJS.ProcessEnv): string {
  const top = run("git", ["rev-parse", "--show-toplevel"], cwd, env);
  if (top.status !== 0) throw new SetupError(`${cwd} is not inside a git repository`);
  return top.stdout.trim();
}

function mutantsReport(mode: Mode, baseArg: string | undefined, env: NodeJS.ProcessEnv): MutantReport & { base?: string } {
  const notes: string[] = [];
  let base: string | undefined;
  try {
    const root = gitRoot(process.cwd(), env);
    const config = readRepoConfig(root);
    base = baseArg ?? config.base ?? DEFAULT_BASE;
    const { ranges } = changedRanges(root, mode, base, env, notes);
    const r = runMutants({ root, ranges, skip: ignoredBy(config.ignore), env, config: config.mutants, stateDir: stateDir(env) });
    return { ...r, notes: [...notes, ...r.notes], ...(mode === "base" ? { base } : {}) };
  } catch (e) {
    if (e instanceof SetupError) return { errors: [e.message], notes, shown: [], ...(mode === "base" && base ? { base } : {}) };
    throw e;
  }
}

function mutantsMain(mode: Mode, base: string | undefined, json: boolean): number {
  let r: MutantReport & { base?: string };
  try {
    r = mutantsReport(mode, base, process.env);
  } catch (e) {
    r = { errors: [`code-hygiene crashed: ${(e as Error).stack ?? String(e)}`], notes: [], shown: [] };
  }
  const lines = [...r.errors.map((e) => `error: ${printable(e)}`), ...r.notes.map((n) => `note: ${printable(n)}`), ...(r.shown.length ? [MUTANTS_ADVICE] : []), mutantsVerdict(r)];
  console.log(json ? JSON.stringify(r, null, 2) : lines.join("\n"));
  const exit = r.errors.length ? 2 : 0;
  recordRun({ source: "code-hygiene", mode, base: mode === "base" ? (r.base ?? base ?? DEFAULT_BASE) : null, exit, findings: null, mutants: r.summary ?? null });
  return exit;
}

function answerMain(args: string[]): number {
  let root: string;
  try {
    root = gitRoot(process.cwd(), process.env);
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 2;
  }
  let config: RepoConfig;
  try {
    config = readRepoConfig(root);
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 2;
  }
  const run = { root, ranges: new Map(), skip: ignoredBy(config.ignore), env: process.env, config: config.mutants, stateDir: stateDir(process.env) };
  const a = answerMutant(args, root, run.stateDir, (m) => verifyKill(run, m));
  if (a.error || !a.record) {
    console.error((a.error ?? "no answer recorded").split("\n").map(printable).join("\n"));
    return 2;
  }
  recordRun(a.record);
  const checked = a.record.checked as KillCheck | undefined;
  if (checked) console.log(`checked: the tests pass on the current code twice, and Stryker caught the mutant (${checked.status}) on ${(a.record.mutant as { file: string }).file}:${checked.line}`);
  console.log(`recorded: ${args[0]} ${args.slice(1).join(" ")}`);
  return 0;
}

function answersMain(): number {
  const path = logPath(process.env);
  const lines = path && existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l) as Record<string, unknown>];
    } catch {
      return [];
    }
  }) : [];
  console.log(answersTable(lines));
  return 0;
}

function main(argv: string[]): number {
  const usage = [
    "usage: code-hygiene [--staged | --base [<ref>]] [--all-smells] [--json]   (--base defaults to base in .code-hygiene.json, else origin/main)",
    "       code-hygiene --mutants (--staged | --base [<ref>]) [--json]   (mutation testing of the added TypeScript/JavaScript lines with Stryker; notes only)",
    '       code-hygiene answer <id> killed | changed | not-useful <reason> [--why "<text>"]   (answer a mutant from the last --mutants run)',
    "       code-hygiene answers   (usefulness per mutator, agent, reason and rule, from the run log)",
    "       code-hygiene record --source <gate name> --exit <code>   (adds a line to the run log)",
  ].join("\n");
  if (argv[0] === "record") return record(argv.slice(1), usage);
  if (argv[0] === "answer") return answerMain(argv.slice(1));
  if (argv[0] === "answers") return argv.length === 1 ? answersMain() : (console.error(usage), 2);
  const args = parseArgs(argv, usage);
  if (typeof args === "number") return args;
  const { mode, base, json, allSmells } = args;
  if (args.mutants) {
    if (mode === "full") {
      console.error(`--mutants needs --staged or --base\n${usage}`);
      return 2;
    }
    return mutantsMain(mode, base, json);
  }
  return hygieneMain(mode, base, json, allSmells);
}

type Args = { mode: Mode; base?: string; json: boolean; allSmells: boolean; mutants: boolean };

function parseArgs(argv: string[], usage: string): Args | number {
  const args: Args = { mode: "full", json: false, allSmells: false, mutants: false };
  const flags: Record<string, () => void> = {
    "--staged": () => (args.mode = "staged"),
    "--json": () => (args.json = true),
    "--all-smells": () => (args.allSmells = true),
    "--mutants": () => (args.mutants = true),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--base") {
      args.mode = "base";
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args.base = next;
        i++;
      }
    } else if (Object.hasOwn(flags, a)) flags[a]!();
    else if (a === "-h" || a === "--help") {
      console.log(usage);
      return 0;
    } else {
      console.error(usage);
      return 2;
    }
  }
  return args;
}

function hygieneMain(mode: Mode, base: string | undefined, json: boolean, allSmells: boolean): number {
  let r: Report;
  try {
    r = runHygiene({ cwd: process.cwd(), mode, base, allSmells });
  } catch (e) {
    r = { findings: [], errors: [`code-hygiene crashed: ${(e as Error).stack ?? String(e)}`], notes: [] };
  }
  const text = json ? JSON.stringify(r, null, 2) : formatReport(r);
  if (text) console.log(text);
  const exit = r.errors.length ? 2 : r.findings.length ? 1 : 0;
  recordRun({ source: "code-hygiene", mode, base: mode === "base" ? (r.base ?? base ?? DEFAULT_BASE) : null, exit, findings: exit === 2 ? null : r.findings.length, smells: r.smells ?? null, allSmells, dead: r.dead ?? null, lint: r.lint ?? null });
  return exit;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
