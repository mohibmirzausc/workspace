import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { replyStyleFor } from "../../pi/extensions/reply-style.ts";

export function claudeReplyStyle(stdin: string, env: NodeJS.ProcessEnv): string | null {
  if (env.CLAUDE_REPLY_STYLE === "0") return null;
  if (env.CLAUDE_CODE_SESSION_ATTENDED === "0" || env.CLAUDE_CODE_ENTRYPOINT === "sdk-cli") return null;
  const prompt = JSON.parse(stdin).prompt;
  if (typeof prompt !== "string") return null;
  const file = env.CLAUDE_REPLY_STYLE_FILE || join(homedir(), ".claude", "reply-style.md");
  const reminder = replyStyleFor(prompt, () => readFileSync(file, "utf8"));
  if (reminder === null) return null;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: reminder } });
}

if (import.meta.main) {
  try {
    const output = claudeReplyStyle(readFileSync(0, "utf8"), process.env);
    if (output !== null) process.stdout.write(`${output}\n`);
  } catch {
    process.exit(0);
  }
}
