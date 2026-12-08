import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type PolicyRule = { id: string; [key: string]: unknown };
type GuardrailsConfig = {
  enabled: boolean;
  applyBuiltinDefaults: boolean;
  features: { policies: boolean };
  policies: { rules: PolicyRule[] };
  [key: string]: unknown;
};
type RawConfig = { policies?: { rules?: PolicyRule[] }; [key: string]: unknown };
type Policy = { protection: string };
type Safety = { kind: "safe" } | { kind: "dangerous"; reason: string };

const piToolFor: Record<string, string> = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Grep: "grep",
  Glob: "find",
  Bash: "bash",
};

const checkoutRoots = new Set<string>();
let registered = false;

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isInsideCheckout(parentURL: string | undefined): boolean {
  if (!parentURL?.startsWith("file:")) return false;
  const parent = fileURLToPath(parentURL);
  for (const root of checkoutRoots) if (parent === root || parent.startsWith(root + sep)) return true;
  return false;
}

function addTsFallbackForCheckoutImports(guardrailsDir: string) {
  checkoutRoots.add(canonicalPath(guardrailsDir));
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const code = (error as { code?: string }).code;
        const eligible =
          (code === "ERR_MODULE_NOT_FOUND" || code === "ERR_UNSUPPORTED_DIR_IMPORT") &&
          specifier.startsWith(".") &&
          isInsideCheckout(context.parentURL) &&
          !/\.[cm]?[jt]s$|\.json$/.test(specifier);
        if (!eligible) throw error;
        for (const suffix of [".ts", "/index.ts"]) {
          try {
            return nextResolve(specifier + suffix, context);
          } catch {}
        }
        throw error;
      }
    },
  });
}

function fixedGuardrailsDir(): string {
  return join(homedir(), ".pi", "agent", "git", "github.com", "mechanical-orchard", "pi-guardrails");
}

function agentDir(env: NodeJS.ProcessEnv): string {
  const configured = env.PI_CODING_AGENT_DIR;
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
  return configured;
}

function localConfigPath(cwd: string): string | null {
  const home = homedir();
  let dir = resolve(cwd);
  while (dir !== home) {
    const piDir = resolve(dir, ".pi");
    if (existsSync(piDir) && statSync(piDir).isDirectory()) return resolve(piDir, "extensions/guardrails.json");
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function readRawConfig(path: string | null): RawConfig | null {
  if (!path) return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const { $schema: _schema, ...rest } = JSON.parse(text);
  return rest;
}

function deepMerge(target: Record<string, any>, source: Record<string, any>) {
  for (const key in source) {
    if (source[key] === undefined) continue;
    if (typeof source[key] === "object" && !Array.isArray(source[key]) && source[key] !== null) {
      if (!target[key] || typeof target[key] !== "object") target[key] = {};
      deepMerge(target[key], source[key]);
    } else {
      target[key] = source[key];
    }
  }
}

export function effectiveConfig(
  defaults: GuardrailsConfig,
  global: RawConfig | null,
  local: RawConfig | null,
): GuardrailsConfig {
  const resolved = structuredClone(defaults);
  if (global) deepMerge(resolved, global);
  if (local) deepMerge(resolved, local);
  const ruleMap = new Map<string, PolicyRule>();
  if (resolved.applyBuiltinDefaults) for (const rule of defaults.policies.rules) ruleMap.set(rule.id, rule);
  for (const rule of global?.policies?.rules ?? []) ruleMap.set(rule.id, rule);
  for (const rule of local?.policies?.rules ?? []) ruleMap.set(rule.id, rule);
  resolved.policies.rules = [...ruleMap.values()];
  return resolved;
}

async function withCwd<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  let moved = false;
  try {
    process.chdir(cwd);
    moved = true;
  } catch {}
  try {
    return await run();
  } finally {
    if (moved) process.chdir(before);
  }
}

export async function secretFiles(
  stdin: string,
  env: NodeJS.ProcessEnv,
  guardrailsDir: string = fixedGuardrailsDir(),
): Promise<string | null> {
  if (env.CLAUDE_SECRET_FILES === "0") return null;
  const input = JSON.parse(stdin);
  const toolName = input?.tool_name;
  const piTool = typeof toolName === "string" ? piToolFor[toolName] : undefined;
  if (!piTool) return null;
  const toolInput = input.tool_input;
  if (typeof toolInput !== "object" || toolInput === null) return null;
  const cwd = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : process.cwd();

  addTsFallbackForCheckoutImports(guardrailsDir);
  const load = (file: string) => import(pathToFileURL(join(guardrailsDir, file)).href);
  const [{ DEFAULT_CONFIG }, rules, targets, core] = await Promise.all([
    load("src/shared/config/defaults.ts"),
    load("extensions/guardrails/rules.ts"),
    load("extensions/guardrails/targets.ts"),
    load("src/core/index.ts"),
  ]);

  const config = effectiveConfig(
    DEFAULT_CONFIG,
    readRawConfig(join(agentDir(env), "extensions", "guardrails.json")),
    readRawConfig(localConfigPath(cwd)),
  );
  if (!config.enabled || !config.features.policies) return null;

  const policies: Policy[] = rules
    .compilePolicies(config.policies.rules)
    .filter((policy: Policy) => rules.BLOCKED_TOOLS[policy.protection].has(piTool))
    .sort((a: Policy, b: Policy) => rules.protectionRank(b.protection) - rules.protectionRank(a.protection));
  if (policies.length === 0) return null;

  const piInput: Record<string, unknown> =
    piTool === "bash"
      ? { command: toolInput.command }
      : { file_path: toolInput.file_path ?? toolInput.notebook_path, path: toolInput.path };
  const found: string[] = await withCwd(cwd, () => targets.extractTargets({ toolName: piTool, input: piInput }, cwd, policies));
  const policyRules = rules.createPolicyRules(policies, cwd);

  for (const target of found) {
    const safety: Safety = await core.checkAction({ kind: "file", path: target, origin: piTool }, policyRules);
    if (safety.kind === "safe") continue;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: safety.reason,
      },
    });
  }
  return null;
}

export async function runHook(guardrailsDir?: string) {
  try {
    const output = await secretFiles(readFileSync(0, "utf8"), process.env, guardrailsDir);
    if (output === null) process.exit(0);
    process.stdout.write(`${output}\n`, () => process.exit(0));
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).replace(/\s+/g, " ").trim();
    process.stderr.write(`secret-files: skipped, access allowed (${message})\n`, () => process.exit(1));
  }
}

if (import.meta.main) await runHook();
