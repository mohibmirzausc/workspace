import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

type Pattern = { pattern: string; description?: string; regex?: boolean };
type Match = { description: string; pattern: string } | undefined;
type GateConfig = { patterns: Pattern[]; useBuiltinMatchers: boolean; requireConfirmation: boolean };
type Matcher = (command: string) => Match;

let registered = false;

function addTsSuffixToRelativeImports() {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && context.parentURL?.endsWith(".ts") && !/\.[cm]?[jt]s$|\.json$/.test(specifier)) {
        for (const suffix of [".ts", "/index.ts"]) {
          try {
            return nextResolve(specifier + suffix, context);
          } catch {}
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

async function loadMatcher(guardrailsDir: string): Promise<{ matcher: Matcher; requireConfirmation: boolean }> {
  addTsSuffixToRelativeImports();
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

export async function permissionGate(stdin: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (env.CLAUDE_PERMISSION_GATE === "0") return null;
  const input = JSON.parse(stdin);
  if (input?.tool_name !== "Bash") return null;
  const command = input.tool_input?.command;
  if (typeof command !== "string") return null;
  const guardrailsDir =
    env.CLAUDE_PERMISSION_GATE_GUARDRAILS_DIR ||
    join(homedir(), ".pi", "agent", "git", "github.com", "mechanical-orchard", "pi-guardrails");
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

if (import.meta.main) {
  try {
    const output = await permissionGate(readFileSync(0, "utf8"), process.env);
    if (output !== null) process.stdout.write(`${output}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message.replace(/\s+/g, " ").trim() : String(error);
    process.stderr.write(`permission-gate: skipped, command allowed (${message})\n`);
    process.exit(1);
  }
}
