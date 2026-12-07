import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SUBAGENT_TYPES = ["scout", "worker", "reviewer", "delegate"];

const CLAUDE_CODE_NOTES = `## Claude Code notes
You run inside Claude Code, not Pi. Tool names in the instructions above map to Claude Code tools: read is Read, bash is Bash, edit is Edit, write is Write. For grep, find and ls use the Grep or Glob tool if you have it, else rg, find and ls in Bash.
contact_supervisor does not exist: put open questions in your final report.
mem_log and mem_ask: use the \`mem log\` and \`mem ask\` CLI in Bash if available.
watchdog_diff does not exist: use git diff in Bash if you have Bash.
Output files such as context.md are not collected: put the result in your final message.`;

export function stripHeader(markdown: string): string {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return (match ? markdown.slice(match[0].length) : markdown).trim();
}

export function findPiAgentFile(type: string, home: string): string | null {
  const candidates = [
    join(home, ".pi", "agent", "agents", `${type}.md`),
    join(home, ".pi", "agent", "npm", "node_modules", "pi-subagents", "agents", `${type}.md`),
  ];
  return candidates.find((file) => existsSync(file)) ?? null;
}

export function subagentStartOutput(stdin: string, home: string): string | null {
  const agentType = JSON.parse(stdin).agent_type;
  if (typeof agentType !== "string" || !SUBAGENT_TYPES.includes(agentType)) return null;
  const file = findPiAgentFile(agentType, home);
  if (file === null) {
    process.stderr.write(`subagent-start: no Pi agent file for ${agentType} under ${home}/.pi/agent, starting a plain subagent\n`);
    return null;
  }
  const additionalContext = `${stripHeader(readFileSync(file, "utf8"))}\n\n${CLAUDE_CODE_NOTES}`;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext } });
}

if (import.meta.main) {
  try {
    const output = subagentStartOutput(readFileSync(0, "utf8"), process.env.CLAUDE_SUBAGENT_HOME || homedir());
    if (output !== null) process.stdout.write(`${output}\n`);
  } catch (error) {
    process.stderr.write(`subagent-start: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(0);
  }
}
