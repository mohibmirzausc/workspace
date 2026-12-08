import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SUBAGENT_TYPES = ["scout", "worker", "reviewer", "delegate", "probe-reviewer"];
const MAX_AGENT_FILE_BYTES = 256 * 1024;

const CLAUDE_CODE_NOTES = `## Claude Code notes
You run inside Claude Code, not Pi. Tool names in the instructions above map to Claude Code tools: read is Read, bash is Bash, edit is Edit, write is Write. For grep, find and ls use the Grep or Glob tool if you have it. Only if Bash is available and Grep or Glob is missing, use rg, find and ls in Bash.
contact_supervisor does not exist: put open questions in your final report.
mem_log and mem_ask: use the \`mem log\` and \`mem ask\` CLI in Bash if available.
Each Bash call that runs \`mem\` already runs it under your own memory session (a hook sets MEM_AGENT and MEM_SESSION for those calls; other commands still see the parent's values): don't run \`mem new-session\` and don't export MEM_AGENT or MEM_SESSION.
watchdog_diff does not exist: if your task contains no diff, say so in your report and review what you can read.
The \`reviewer\` type has no Bash and never runs commands: it uses Read, the diff and the files given in its task, and says in its report what it could not inspect.
The \`probe-reviewer\` type has only Bash: every Bash command runs inside the nono sandbox in a scratch folder, and its other tools are denied. The \`mem\` CLI is denied inside the sandbox, so put findings in the final report.
For \`probe-reviewer\`, the Pi text about the sandbox does not match Claude exactly: the network is limited to what the sandbox policy allows, not absent, and writes go to the scratch folder plus the system temp folders (/tmp and /var/folders), not the scratch folder alone.
Output files such as context.md are not collected: return the full result in your final message unless the task asks for a file.
Ignore Pi extension and subagentOnlyExtensions setup. Write files only when the task gives you ownership of them.
These Claude Code notes override any Pi-specific mechanics in the instructions above.`;

export function stripHeader(markdown: string): string {
  const text = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const lines = text.split("\n");
  const isMarker = (line: string) => line.replace(/\r$/, "") === "---";
  if (!isMarker(lines[0])) return text.trim();
  const close = lines.findIndex((line, index) => index > 0 && isMarker(line));
  if (close === -1) return text.trim();
  return lines.slice(close + 1).join("\n").trim();
}

function readRegularFile(file: string): string | null {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.size > MAX_AGENT_FILE_BYTES) return null;
    const buffer = Buffer.alloc(MAX_AGENT_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_AGENT_FILE_BYTES) return null;
    return buffer.toString("utf8", 0, length);
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function readPiAgentFile(type: string, home: string): string | null {
  const candidates = [
    join(home, ".pi", "agent", "agents", `${type}.md`),
    join(home, ".pi", "agent", "npm", "node_modules", "pi-subagents", "agents", `${type}.md`),
  ];
  for (const file of candidates) {
    const content = readRegularFile(file);
    if (content !== null) return content;
  }
  return null;
}

export function subagentStartOutput(stdin: string, home: string): string | null {
  const agentType = JSON.parse(stdin).agent_type;
  if (typeof agentType !== "string" || !SUBAGENT_TYPES.includes(agentType)) return null;
  const content = readPiAgentFile(agentType, home);
  if (content === null) {
    process.stderr.write(`subagent-start: no usable Pi agent file for ${agentType} under ${home}/.pi/agent, starting a plain subagent\n`);
    return null;
  }
  const additionalContext = `${stripHeader(content)}\n\n${CLAUDE_CODE_NOTES}`;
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
