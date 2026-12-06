import { readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Pattern = { pattern: string; description?: string; regex?: boolean };
type Match = { description: string; pattern: string } | undefined;
type GateConfig = { patterns: Pattern[]; useBuiltinMatchers: boolean; requireConfirmation: boolean };
type Matcher = (command: string) => Match;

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

async function loadMatcher(guardrailsDir: string): Promise<{ matcher: Matcher; requireConfirmation: boolean }> {
  addTsFallbackForCheckoutImports(guardrailsDir);
  const dangerous = await import(pathToFileURL(join(guardrailsDir, "src/core/commands/dangerous.ts")).href);
  const defaults = await import(pathToFileURL(join(guardrailsDir, "src/shared/config/defaults.ts")).href);
  const gate: GateConfig = defaults.DEFAULT_CONFIG.permissionGate;
  const patterns = dangerous.compileCommandPatterns(gate.patterns);
  const matcher: Matcher = (command) =>
    dangerous.checkDangerousCommand({
      command,
      patterns,
      useBuiltinMatchers: gate.useBuiltinMatchers,
      fallbackPatterns: gate.patterns,
    });
  return { matcher, requireConfirmation: gate.requireConfirmation };
}

function fixedGuardrailsDir(): string {
  return join(homedir(), ".pi", "agent", "git", "github.com", "mechanical-orchard", "pi-guardrails");
}

export async function permissionGate(
  stdin: string,
  env: NodeJS.ProcessEnv,
  guardrailsDir: string = fixedGuardrailsDir(),
): Promise<string | null> {
  if (env.CLAUDE_PERMISSION_GATE === "0") return null;
  const input = JSON.parse(stdin);
  if (input?.tool_name !== "Bash") return null;
  const command = input.tool_input?.command;
  if (typeof command !== "string") return null;
  const { matcher, requireConfirmation } = await loadMatcher(guardrailsDir);
  const match = matcher(command);
  if (!match || !requireConfirmation) return null;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: `Dangerous command: ${match.description} (pi-guardrails)`,
    },
  });
}

export async function runHook(guardrailsDir?: string) {
  try {
    const output = await permissionGate(readFileSync(0, "utf8"), process.env, guardrailsDir);
    if (output !== null) process.stdout.write(`${output}\n`);
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).replace(/\s+/g, " ").trim();
    process.stderr.write(`permission-gate: skipped, command allowed (${message})\n`);
    process.exit(1);
  }
}

if (import.meta.main) await runHook();
