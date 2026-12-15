import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Mode = "full" | "staged" | "base";
export type Finding = { layer: "global" | "repo" | "duplicates"; id: string; file: string; line: number; message: string };
export type Report = { findings: Finding[]; errors: string[]; notes: string[] };
export type Options = { cwd: string; mode?: Mode; base?: string; env?: NodeJS.ProcessEnv; globalDir?: string };

type Ranges = Map<string, [number, number][]>;
type Clone = { firstFile: { name: string; start: number; end: number }; secondFile: { name: string; start: number; end: number }; lines: number };

const GLOBAL_DIR = import.meta.dirname;
const OPT_OUT_FILE = ".code-hygiene.json";
const OPT_OUT_KEYS = new Set(["disable"]);

export function addedLines(diff: string): Ranges {
  const ranges: Ranges = new Map();
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? undefined : line.slice(4).replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || file === undefined) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count === 0) continue;
    ranges.set(file, [...(ranges.get(file) ?? []), [start, start + count - 1]]);
  }
  return ranges;
}

const touches = (ranges: Ranges, file: string, start: number, end: number) =>
  (ranges.get(file) ?? []).some(([a, b]) => a <= end && start <= b);

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") return { missing: true, status: -1, stdout: "", stderr: "" };
  return { missing: false, status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function readOptOut(root: string, errors: string[]): Set<string> {
  const path = join(root, OPT_OUT_FILE);
  if (!existsSync(path)) return new Set();
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const unknown = Object.keys(data).filter((k) => !OPT_OUT_KEYS.has(k));
    if (unknown.length) {
      errors.push(`${OPT_OUT_FILE}: unknown key ${unknown.join(", ")} (allowed: ${[...OPT_OUT_KEYS].join(", ")})`);
      return new Set();
    }
    const disable = data.disable ?? [];
    if (!Array.isArray(disable) || !disable.every((x) => typeof x === "string")) {
      errors.push(`${OPT_OUT_FILE}: "disable" must be a list of rule ids`);
      return new Set();
    }
    return new Set(disable);
  } catch (e) {
    errors.push(`${OPT_OUT_FILE}: ${(e as Error).message}`);
    return new Set();
  }
}

function astGrep(layer: "global" | "repo", config: string, root: string, files: string[] | undefined, env: NodeJS.ProcessEnv, errors: string[]): Finding[] {
  if (files !== undefined && files.length === 0) return [];
  const r = run("ast-grep", ["scan", "-c", config, "--json=stream", ...(files ?? ["."])], root, env);
  if (r.missing) {
    errors.push("ast-grep not found on PATH. It comes from Nix (workspace home.nix): run install.sh.");
    return [];
  }
  if (r.status !== 0 && r.status !== 1) {
    errors.push(`ast-grep scan (${layer}) failed: ${r.stderr.trim()}`);
    return [];
  }
  return r.stdout
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { ruleId: string; file: string; message: string; range: { start: { line: number } } })
    .map((m) => ({ layer, id: m.ruleId, file: m.file, line: m.range.start.line + 1, message: m.message }));
}

function duplicates(root: string, mode: Mode, ranges: Ranges | undefined, globalDir: string, env: NodeJS.ProcessEnv, errors: string[], notes: string[]): Finding[] {
  const repoConfig = join(root, ".jscpd.json");
  const config = existsSync(repoConfig) ? repoConfig : join(globalDir, "jscpd.json");
  const settings = JSON.parse(readFileSync(config, "utf8")) as { threshold?: number; path?: string[] };
  const out = mkdtempSync(join(tmpdir(), "code-hygiene-jscpd-"));
  const paths = settings.path?.length ? [] : ["."];
  const r = run("jscpd", ["--config", config, "--reporters", "json", "--output", out, "--silent", ...paths], root, env);
  if (r.missing) {
    errors.push("jscpd not found on PATH. It comes from Nix (workspace home.nix): run install.sh.");
    return [];
  }
  const reportPath = join(out, "jscpd-report.json");
  if (!existsSync(reportPath)) {
    if (r.status !== 0) errors.push(`jscpd failed (exit ${r.status}): ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
    return [];
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as { duplicates: Clone[]; statistics: { total: { percentage: number; clones: number } } };
  if (mode === "full") {
    const { percentage, clones } = report.statistics.total;
    const threshold = settings.threshold;
    if (threshold !== undefined && percentage > threshold) {
      return [{ layer: "duplicates", id: "duplicate-threshold", file: ".", line: 0, message: `${clones} copies, ${percentage}% duplicated lines, over the threshold of ${threshold}% in ${config === repoConfig ? ".jscpd.json" : "the global default"}` }];
    }
    if (clones > 0) notes.push(`jscpd: ${clones} ${clones === 1 ? "copy" : "copies"} (${percentage}% duplicated lines), within the threshold`);
    return [];
  }
  const findings: Finding[] = [];
  for (const c of report.duplicates) {
    const sides = [c.firstFile, c.secondFile];
    for (const [i, side] of sides.entries()) {
      if (!ranges || !touches(ranges, side.name, side.start, side.end)) continue;
      const other = sides[1 - i]!;
      findings.push({ layer: "duplicates", id: "duplicate", file: side.name, line: side.start, message: `lines ${side.start}-${side.end} copy ${other.name}:${other.start}-${other.end}; reuse or share one helper` });
      break;
    }
  }
  return findings;
}

export function runHygiene(opts: Options): Report {
  const env = opts.env ?? process.env;
  const mode = opts.mode ?? "full";
  const globalDir = opts.globalDir ?? GLOBAL_DIR;
  const errors: string[] = [];
  const notes: string[] = [];
  const top = run("git", ["rev-parse", "--show-toplevel"], opts.cwd, env);
  if (top.status !== 0) return { findings: [], errors: [`${opts.cwd} is not inside a git repository`], notes };
  const root = top.stdout.trim();

  let ranges: Ranges | undefined;
  if (mode !== "full") {
    let diffArgs = ["diff", "-U0", "--no-color", "--no-ext-diff", "--cached"];
    if (mode === "base") {
      const mb = run("git", ["merge-base", opts.base ?? "origin/main", "HEAD"], root, env);
      if (mb.status !== 0) return { findings: [], errors: [`git merge-base ${opts.base ?? "origin/main"} HEAD failed: ${mb.stderr.trim()}`], notes };
      diffArgs = ["diff", "-U0", "--no-color", "--no-ext-diff", mb.stdout.trim()];
    }
    const diff = run("git", diffArgs, root, env);
    if (diff.status !== 0) return { findings: [], errors: [`git ${diffArgs.join(" ")} failed: ${diff.stderr.trim()}`], notes };
    ranges = addedLines(diff.stdout);
  }
  const files = ranges ? [...ranges.keys()].filter((f) => existsSync(join(root, f))) : undefined;
  const disabled = readOptOut(root, errors);
  if (errors.length) return { findings: [], errors, notes };

  const findings: Finding[] = astGrep("global", join(globalDir, "sgconfig.yml"), root, files, env, errors).filter((f) => !disabled.has(f.id));
  if (errors.length) return { findings: [], errors, notes };

  if (existsSync(join(root, "sgconfig.yml"))) {
    const t = run("ast-grep", ["test", "--skip-snapshot-tests"], root, env);
    if (t.status !== 0) errors.push(`ast-grep test failed for the repo rules:\n${(t.stdout + t.stderr).trim().split("\n").slice(-15).join("\n")}`);
    else findings.push(...astGrep("repo", join(root, "sgconfig.yml"), root, files, env, errors));
  }

  if (!disabled.has("duplicates")) findings.push(...duplicates(root, mode, ranges, globalDir, env, errors, notes));

  const kept = ranges ? findings.filter((f) => f.layer === "duplicates" || touches(ranges!, f.file, f.line, f.line)) : findings;
  return { findings: kept, errors, notes };
}

export function formatReport(r: Report): string {
  const lines = [
    ...r.errors.map((e) => `error: ${e}`),
    ...r.findings.map((f) => `${f.file}:${f.line}: [${f.layer}/${f.id}] ${f.message}`),
    ...r.notes.map((n) => `note: ${n}`),
  ];
  return lines.join("\n");
}

function main(argv: string[]): number {
  const usage = "usage: code-hygiene [--staged | --base <ref>] [--json]";
  let mode: Mode = "full";
  let base: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--staged") mode = "staged";
    else if (a === "--base") {
      mode = "base";
      base = argv[++i];
      if (!base) {
        console.error(usage);
        return 2;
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
  const r = runHygiene({ cwd: process.cwd(), mode, base });
  const text = json ? JSON.stringify(r, null, 2) : formatReport(r);
  if (text) console.log(text);
  return r.errors.length ? 2 : r.findings.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
