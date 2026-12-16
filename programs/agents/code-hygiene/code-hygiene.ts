import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";

export type Mode = "full" | "staged" | "base";
export type Place = { file: string; start: number; end: number };
export type Finding = { layer: "global" | "repo" | "duplicates"; id: string; file: string; line: number; endLine?: number; other?: Place; message: string };
export type Report = { findings: Finding[]; errors: string[]; notes: string[]; base?: string };
export type Options = { cwd: string; mode?: Mode; base?: string; env?: NodeJS.ProcessEnv; globalDir?: string };

type Ranges = Map<string, [number, number][]>;
type Clone = { firstFile: { name: string; start: number; end: number }; secondFile: { name: string; start: number; end: number } };

const GLOBAL_DIR = import.meta.dirname;
const DEFAULT_BASE = "origin/main";
const OPT_OUT_FILE = ".code-hygiene.json";
const OPT_OUT_KEYS = new Set(["disable", "base"]);
const REF_NAME = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const COPY_NOTES_MAX = 50;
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

function readRepoConfig(root: string): { disabled: Set<string>; base?: string } {
  const path = join(root, OPT_OUT_FILE);
  if (!existsSync(path)) return { disabled: new Set() };
  const data = readJson(path, OPT_OUT_FILE);
  checkKeys(data, OPT_OUT_KEYS, OPT_OUT_FILE);
  const disable = data.disable ?? [];
  if (!Array.isArray(disable) || !disable.every((x) => typeof x === "string")) throw new SetupError(`${OPT_OUT_FILE}: "disable" must be a list of rule ids`);
  const base = data.base;
  if (base !== undefined && (typeof base !== "string" || !REF_NAME.test(base) || base.includes("..") || base.endsWith("HEAD"))) {
    throw new SetupError(`${OPT_OUT_FILE}: "base" must be a branch or ref name such as "origin/develop", not HEAD`);
  }
  return { disabled: new Set(disable), base };
}

function copyNotes(clones: Clone[], rel: (name: string) => string): string[] {
  const place = (s: Clone["firstFile"]) => `${rel(s.name)}:${s.start}-${s.end}`;
  const notes = clones.slice(0, COPY_NOTES_MAX).map((c) => `copy: ${place(c.firstFile)} = ${place(c.secondFile)}`);
  if (clones.length > COPY_NOTES_MAX) notes.push(`and ${clones.length - COPY_NOTES_MAX} more copies`);
  return notes;
}

function checkRepoSgconfig(path: string) {
  const text = readFileSync(path, "utf8");
  if (/^\s*customLanguages\s*:/m.test(text)) {
    throw new SetupError("sgconfig.yml in this repo sets customLanguages, which makes ast-grep load a native library from the repo. code-hygiene does not run that. Ask the user whether this repo is trusted.");
  }
}

function astGrep(layer: "global" | "repo", config: string, root: string, files: string[] | undefined, env: NodeJS.ProcessEnv): Finding[] {
  const batches: string[][] = [];
  if (files === undefined) batches.push(["."]);
  else for (let i = 0; i < files.length; i += FILE_BATCH) batches.push(files.slice(i, i + FILE_BATCH));
  const findings: Finding[] = [];
  for (const batch of batches) {
    const r = run("ast-grep", ["scan", "-c", config, "--json=stream", "--", ...batch], root, env);
    if (r.status !== 0 && r.status !== 1) throw new SetupError(`ast-grep scan (${layer} rules) failed: ${r.stderr.trim() || `exit ${r.status}`}`);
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

function duplicates(root: string, mode: Mode, ranges: Ranges | undefined, globalDir: string, env: NodeJS.ProcessEnv, notes: string[], base: string): Finding[] {
  const { settings, label } = jscpdSettings(root, globalDir);
  const out = mkdtempSync(join(tmpdir(), "code-hygiene-jscpd-"));
  try {
    const config = join(out, "config.json");
    const { path, ignore, ...rest } = settings;
    const paths = stringList(path, label, "path").map((p) => (isAbsolute(p) ? p : `./${p}`));
    const ignores = stringList(ignore, label, "ignore");
    if (ignores.some((p) => p.includes(","))) throw new SetupError(`${label}: an "ignore" entry has a comma, which jscpd reads as two patterns`);
    writeFileSync(config, JSON.stringify({ ...JSCPD_LIMITS, ...rest, output: out, reporters: ["json"], silent: true, absolute: false }));
    const args = ["--config", config, "--store", "", "--reporters", "json", "--output", out, "--silent"];
    if (ignores.length) args.push("--ignore", ignores.join(","));
    const r = run("jscpd", [...args, "--", ...(paths.length ? paths : ["."])], root, env);
    const reportPath = join(out, "jscpd-report.json");
    if (!existsSync(reportPath)) {
      if (r.status !== 0) throw new SetupError(`jscpd failed (exit ${r.status}): ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
      return [];
    }
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as { duplicates: Clone[]; statistics: { total: { percentage: number; clones: number } } };
    const rel = (name: string) => (isAbsolute(name) ? relative(root, name) : name);
    if (mode === "full") {
      const { percentage, clones } = report.statistics.total;
      const threshold = typeof settings.threshold === "number" ? settings.threshold : undefined;
      if (threshold !== undefined && percentage > threshold) {
        notes.push(...copyNotes(report.duplicates, rel));
        return [{ layer: "duplicates", id: "duplicate-threshold", file: ".", line: 0, message: `${clones} copies, ${percentage}% duplicated lines, over the threshold of ${threshold}% in ${label}. Run code-hygiene --base ${base} to see the copies your change added.` }];
      }
      if (clones > 0) {
        const n = `${clones} ${clones === 1 ? "copy" : "copies"} (${percentage}% duplicated lines)`;
        notes.push(threshold === undefined ? `jscpd: ${n}; no threshold set. Run code-hygiene --base ${base} to see copies your change added.` : `jscpd: ${n}, within the threshold of ${threshold}%`);
        notes.push(...copyNotes(report.duplicates, rel));
      }
      return [];
    }
    const findings: Finding[] = [];
    for (const c of report.duplicates) {
      const sides: Place[] = [c.firstFile, c.secondFile].map((s) => ({ file: rel(s.name), start: s.start, end: s.end }));
      for (const [i, side] of sides.entries()) {
        if (!ranges || !touches(ranges, side.file, side.start, side.end)) continue;
        const other = sides[1 - i]!;
        findings.push({ layer: "duplicates", id: "duplicate", file: side.file, line: side.start, endLine: side.end, other, message: `lines ${side.start}-${side.end} copy ${other.file}:${other.start}-${other.end}; reuse it or share one helper` });
        break;
      }
    }
    return findings;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function changedRanges(root: string, mode: Mode, ref: string, env: NodeJS.ProcessEnv, notes: string[]): Ranges {
  if (mode === "staged") {
    const staged = git(["diff", "--cached", "--name-only", "-z"], root, env).split("\0").filter(Boolean);
    const unstaged = new Set(git(["diff", "--name-only", "-z"], root, env).split("\0").filter(Boolean));
    const both = staged.filter((f) => unstaged.has(f));
    if (both.length) throw new SetupError(`unstaged changes in ${both.slice(0, 5).join(", ")}${both.length > 5 ? " and more" : ""}. --staged reads the files on disk, so stage them (git add) or check with --base instead.`);
    return addedLines(git([...GIT_DIFF, "--cached"], root, env));
  }
  const mb = run("git", ["merge-base", "--end-of-options", ref, "HEAD"], root, env);
  if (mb.status !== 0) throw new SetupError(`git merge-base ${ref} HEAD failed: ${mb.stderr.trim() || "no common commit"}`);
  const mergeBase = mb.stdout.trim();
  if (mergeBase === git(["rev-parse", "HEAD"], root, env).trim()) notes.push(`base ${ref} is at HEAD: only uncommitted lines were checked`);
  const ranges = addedLines(git([...GIT_DIFF, mergeBase], root, env));
  for (const f of git(["ls-files", "--others", "--exclude-standard", "-z"], root, env).split("\0").filter(Boolean)) ranges.set(f, [WHOLE_FILE]);
  return ranges;
}

function dedupe(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const key = `${f.id}\0${f.file}\0${f.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function runHygiene(opts: Options): Report {
  const env = opts.env ?? process.env;
  const mode = opts.mode ?? "full";
  const globalDir = opts.globalDir ?? GLOBAL_DIR;
  const notes: string[] = [];
  let base: string | undefined;
  try {
    const top = run("git", ["rev-parse", "--show-toplevel"], opts.cwd, env);
    if (top.status !== 0) throw new SetupError(`${opts.cwd} is not inside a git repository`);
    const root = top.stdout.trim();
    const { disabled, base: repoBase } = readRepoConfig(root);
    base = opts.base ?? repoBase ?? DEFAULT_BASE;
    const ranges = mode === "full" ? undefined : changedRanges(root, mode, base, env, notes);
    const files = ranges ? [...ranges.keys()].filter((f) => existsSync(join(root, f))) : undefined;
    const repoSg = join(root, "sgconfig.yml");
    if (existsSync(repoSg)) checkRepoSgconfig(repoSg);

    const findings: Finding[] = [];
    if (!files || files.length) findings.push(...astGrep("global", join(globalDir, "sgconfig.yml"), root, files, env).filter((f) => !disabled.has(f.id)));
    if (existsSync(repoSg)) {
      const t = run("ast-grep", ["test", "--skip-snapshot-tests"], root, env);
      if (t.status !== 0) throw new SetupError(`ast-grep test failed for the repo rules:\n${(t.stdout + t.stderr).trim().split("\n").slice(-15).join("\n")}`);
      if (!files || files.length) findings.push(...astGrep("repo", repoSg, root, files, env));
    }
    if (!disabled.has("duplicates")) findings.push(...duplicates(root, mode, ranges, globalDir, env, notes, base));

    const kept = ranges ? findings.filter((f) => f.layer === "duplicates" || touches(ranges, f.file, f.line, f.endLine ?? f.line)) : findings;
    const sorted = dedupe(kept).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id));
    return mode === "base" ? { findings: sorted, errors: [], notes, base } : { findings: sorted, errors: [], notes };
  } catch (e) {
    if (e instanceof SetupError) return mode === "base" && base ? { findings: [], errors: [e.message], notes, base } : { findings: [], errors: [e.message], notes };
    throw e;
  }
}

const printable = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

export function formatReport(r: Report): string {
  const lines = [
    ...r.errors.map((e) => `error: ${e}`),
    ...r.findings.map((f) => printable(`${f.file}:${f.line}: [${f.layer}/${f.id}] ${f.message}`)),
    ...r.notes.map((n) => `note: ${printable(n)}`),
  ];
  if (r.findings.length && !r.errors.length) lines.push(HOW_TO_REACT);
  return lines.join("\n");
}

type Run = { source: string; mode: Mode | null; base: string | null; exit: number; findings: number | null };

const absolute = (path: string | undefined) => (path && isAbsolute(path) ? path : undefined);

function logPath(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CODE_HYGIENE_LOG === "off") return undefined;
  const state = absolute(env.XDG_STATE_HOME) ?? join(absolute(env.HOME) ?? homedir(), ".local", "state");
  return absolute(env.CODE_HYGIENE_LOG) ?? join(state, "code-hygiene", "runs.jsonl");
}

function identity(env: NodeJS.ProcessEnv) {
  return {
    harness: env.CLAUDECODE ? "claude" : env.PI_CODING_AGENT ? "pi" : null,
    agent: env.MEM_AGENT || null,
    session: (env.CLAUDECODE ? env.MEM_SESSION || env.CLAUDE_CODE_SESSION_ID : env.PI_SESSION_ID || env.MEM_SESSION) || null,
    parent: env.PI_SUBAGENT_PARENT_SESSION || null,
  };
}

function recordRun(run: Run, env: NodeJS.ProcessEnv = process.env) {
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

function main(argv: string[]): number {
  const usage = "usage: code-hygiene [--staged | --base [<ref>]] [--json]   (--base defaults to base in .code-hygiene.json, else origin/main)\n       code-hygiene record --source <gate name> --exit <code>   (adds a line to the run log)";
  if (argv[0] === "record") return record(argv.slice(1), usage);
  let mode: Mode = "full";
  let base: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--staged") mode = "staged";
    else if (a === "--base") {
      mode = "base";
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        base = next;
        i++;
      }
    } else if (a === "--json") json = true;
    else if (a === "-h" || a === "--help") {
      console.log(usage);
      return 0;
    } else {
      console.error(usage);
      return 2;
    }
  }
  let r: Report;
  try {
    r = runHygiene({ cwd: process.cwd(), mode, base });
  } catch (e) {
    r = { findings: [], errors: [`code-hygiene crashed: ${(e as Error).stack ?? String(e)}`], notes: [] };
  }
  const text = json ? JSON.stringify(r, null, 2) : formatReport(r);
  if (text) console.log(text);
  const exit = r.errors.length ? 2 : r.findings.length ? 1 : 0;
  recordRun({ source: "code-hygiene", mode, base: mode === "base" ? (r.base ?? base ?? DEFAULT_BASE) : null, exit, findings: exit === 2 ? null : r.findings.length });
  return exit;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
