import { readFileSync } from "node:fs";
import { decide, resolveLikePi } from "../../pi/extensions/no-comments.ts";

type ClaudeEdit = { old_string: string; new_string: string; replace_all?: boolean };

const isEdit = (e: any): e is ClaudeEdit =>
  typeof e?.old_string === "string" &&
  typeof e?.new_string === "string" &&
  (e.replace_all === undefined || typeof e.replace_all === "boolean");

function replaceOne(text: string, edit: ClaudeEdit): string | undefined {
  if (edit.old_string === "" || !text.includes(edit.old_string)) return undefined;
  if (edit.replace_all === true) return text.split(edit.old_string).join(edit.new_string);
  const at = text.indexOf(edit.old_string);
  return text.slice(0, at) + edit.new_string + text.slice(at + edit.old_string.length);
}

function resultOfEdits(path: string, cwd: string, edits: ClaudeEdit[]): string | undefined {
  let text = readFileSync(resolveLikePi(path, cwd), "utf8");
  for (const edit of edits) {
    const next = replaceOne(text, edit);
    if (next === undefined) return undefined;
    text = next;
  }
  return text;
}

export function piCallFor(toolName: string, input: Record<string, any>, cwd: string): { tool: "write" | "edit"; input: Record<string, any> } | undefined {
  const path = input.file_path;
  if (typeof path !== "string" || path === "") return undefined;
  if (toolName === "Write") return typeof input.content !== "string" ? undefined : { tool: "write", input: { path, content: input.content } };
  if (toolName === "Edit" && isEdit(input)) {
    if (input.replace_all === true) {
      const content = resultOfEdits(path, cwd, [input]);
      return content === undefined ? undefined : { tool: "write", input: { path, content } };
    }
    return { tool: "edit", input: { path, oldText: input.old_string, newText: input.new_string } };
  }
  if (toolName === "MultiEdit" && Array.isArray(input.edits) && input.edits.every(isEdit)) {
    const content = resultOfEdits(path, cwd, input.edits);
    return content === undefined ? undefined : { tool: "write", input: { path, content } };
  }
  return undefined;
}

export function claudeNoComments(stdin: string, env: NodeJS.ProcessEnv): string | null {
  if (env.CLAUDE_NO_COMMENTS === "0") return null;
  const payload = JSON.parse(stdin);
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  const call = piCallFor(payload.tool_name, payload.tool_input ?? {}, cwd);
  if (!call) return null;
  const verdict = decide(call.tool, call.input, cwd);
  if (!verdict) return null;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.reason },
  });
}

if (import.meta.main) {
  try {
    const output = claudeNoComments(readFileSync(0, "utf8"), process.env);
    if (output !== null) process.stdout.write(`${output}\n`);
  } catch {
    process.exit(0);
  }
}
