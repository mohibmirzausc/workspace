import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";

export type StatusInput = {
  session_id?: string;
  model?: { id?: string; display_name?: string };
  effort?: { level?: string };
  workspace?: { current_dir?: string; project_dir?: string };
  cwd?: string;
  cost?: { total_cost_usd?: number; total_lines_added?: number; total_lines_removed?: number };
  context_window?: {
    used_percentage?: number | null;
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
  };
  rate_limits?: {
    five_hour?: { used_percentage?: number };
    seven_day?: { used_percentage?: number };
  };
};

export type GitState = { branch: string; dirty: boolean };
export type MemIdentity = { agent: string; session: string };

const color = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  magenta: (s: string) => `\x1b[35m${s}\x1b[0m`,
};

export function contextPercent(input: StatusInput): number | undefined {
  const window = input.context_window;
  if (!window) return undefined;
  if (typeof window.used_percentage === "number") return Math.round(window.used_percentage);
  const used = window.total_input_tokens ?? 0;
  const size = window.context_window_size ?? 0;
  if (used <= 0 || size <= 0) return undefined;
  return Math.round((used * 100) / size);
}

function contextPart(percent: number | undefined): string | undefined {
  if (percent === undefined) return undefined;
  const text = `ctx ${percent}%`;
  if (percent >= 75) return color.red(text);
  if (percent >= 50) return color.yellow(text);
  return color.cyan(text);
}

function modelPart(input: StatusInput): string {
  const name = input.model?.display_name || input.model?.id || "?";
  const effort = input.effort?.level;
  return color.green(effort ? `${name} ${effort}` : name);
}

function placePart(input: StatusInput, git: GitState | undefined): string {
  const current = input.workspace?.current_dir || input.cwd || "";
  const project = input.workspace?.project_dir || "";
  const inside = project && current !== project && current.startsWith(`${project}/`);
  const place = inside ? `${basename(project)}/${relative(project, current)}` : basename(current) || "?";
  if (!git?.branch) return place;
  return `${place} ${color.magenta(git.branch + (git.dirty ? "*" : ""))}`;
}

function linesPart(input: StatusInput): string | undefined {
  const added = input.cost?.total_lines_added ?? 0;
  const removed = input.cost?.total_lines_removed ?? 0;
  if (added <= 0 && removed <= 0) return undefined;
  return [added > 0 ? color.green(`+${added}`) : "", removed > 0 ? color.red(`-${removed}`) : ""].filter(Boolean).join(" ");
}

export function shortCount(count: number): string {
  if (count >= 1_000_000) return `${Math.floor(count / 100_000) / 10}M`;
  if (count >= 1000) return `${Math.floor(count / 1000)}k`;
  return String(Math.floor(count));
}

function tokensPart(input: StatusInput): string | undefined {
  const tokensIn = input.context_window?.total_input_tokens ?? 0;
  const tokensOut = input.context_window?.total_output_tokens ?? 0;
  if (tokensIn <= 0 && tokensOut <= 0) return undefined;
  return `${color.dim("↑")}${shortCount(tokensIn)} ${color.dim("↓")}${shortCount(tokensOut)}`;
}

function costPart(input: StatusInput): string | undefined {
  const cost = input.cost?.total_cost_usd ?? 0;
  if (cost <= 0) return undefined;
  return color.yellow(`$${cost.toFixed(2)}`);
}

function limitColor(percent: number): (s: string) => string {
  if (percent >= 80) return color.red;
  if (percent >= 50) return color.yellow;
  return color.cyan;
}

function limitsPart(input: StatusInput): string | undefined {
  const limits: [string, number | undefined][] = [
    ["5h", input.rate_limits?.five_hour?.used_percentage],
    ["7d", input.rate_limits?.seven_day?.used_percentage],
  ];
  const shown = limits
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .map(([label, percent]) => `${color.dim(label)} ${limitColor(percent)(`${Math.round(percent)}%`)}`);
  return shown.length ? shown.join(" ") : undefined;
}

function memPart(identity: MemIdentity | undefined): string | undefined {
  if (!identity) return undefined;
  return color.dim(`mem ${identity.agent}·${identity.session.slice(-4)}`);
}

export function render(input: StatusInput, git?: GitState, identity?: MemIdentity): string {
  const parts = [
    modelPart(input),
    placePart(input, git),
    contextPart(contextPercent(input)),
    linesPart(input),
    memPart(identity),
    tokensPart(input),
    costPart(input),
    limitsPart(input),
  ];
  return parts.filter((part): part is string => Boolean(part)).join(color.dim(" │ "));
}

export function readGit(dir: string): GitState | undefined {
  if (!dir) return undefined;
  const run = (args: string[]) => spawnSync("git", ["--no-optional-locks", "-C", dir, ...args], { encoding: "utf8", timeout: 400 });
  const branch = run(["branch", "--show-current"]);
  if (branch.status !== 0) return undefined;
  const name = branch.stdout.trim() || "detached";
  const status = run(["status", "--porcelain", "--untracked-files=no"]);
  return { branch: name, dirty: status.status === 0 && status.stdout.trim() !== "" };
}

const MEM_SESSION_RE = /^S[0-9A-Z]{26}$/;

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function readMemIdentity(sessionId: string | undefined, env: NodeJS.ProcessEnv): MemIdentity | undefined {
  if (!sessionId || !/^[\w-]{1,128}$/.test(sessionId)) return undefined;
  const home = env.MEM_HOME?.trim() || join(homedir(), "src", "memory");
  const dir = join(home, ".mem", "claude-sessions");
  const fallbackAgent = env.MEM_AGENT?.trim() || "mem";
  const recordText = readText(join(dir, `${sessionId}.json`));
  if (recordText) {
    try {
      const record = JSON.parse(recordText);
      if (typeof record.session === "string" && MEM_SESSION_RE.test(record.session)) {
        return { agent: typeof record.agent === "string" && record.agent ? record.agent : fallbackAgent, session: record.session };
      }
    } catch {
      return undefined;
    }
  }
  const mapped = readText(join(dir, sessionId))?.trim();
  if (mapped && MEM_SESSION_RE.test(mapped)) return { agent: fallbackAgent, session: mapped };
  return undefined;
}

function main(): void {
  let input: StatusInput = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    input = {};
  }
  const dir = input.workspace?.current_dir || input.cwd || "";
  process.stdout.write(render(input, readGit(dir), readMemIdentity(input.session_id, process.env)));
}

if (import.meta.main) main();
