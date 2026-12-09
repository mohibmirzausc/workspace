import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { MAX_BYTES, decide, readExisting } from "../../pi/extensions/no-comments.ts";

type ClaudeEdit = { old_string: string; new_string: string; replace_all?: boolean };

const isEdit = (e: any): e is ClaudeEdit =>
  typeof e?.old_string === "string" &&
  typeof e?.new_string === "string" &&
  (e.replace_all === undefined || typeof e.replace_all === "boolean");

const resolveLiteral = (path: string, cwd: string) => (isAbsolute(path) ? resolve(path) : resolve(cwd, path));

function replaceOne(text: string, edit: ClaudeEdit): string | undefined {
  if (edit.old_string === "") return undefined;
  const first = text.indexOf(edit.old_string);
  if (first === -1) return undefined;
  if (edit.replace_all !== true) return text.slice(0, first) + edit.new_string + text.slice(first + edit.old_string.length);
  let count = 0;
  for (let at = first; at !== -1; at = text.indexOf(edit.old_string, at + edit.old_string.length)) count += 1;
  const projected = text.length + count * (edit.new_string.length - edit.old_string.length);
  if (projected > MAX_BYTES) return undefined;
  return text.split(edit.old_string).join(edit.new_string);
}

function resultOfEdits(path: string, cwd: string, edits: ClaudeEdit[]): string | undefined {
  const existing = readExisting(resolveLiteral(path, cwd));
  if (existing === undefined) return undefined;
  let text = existing.replace(/\r\n/g, "\n");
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

const NOTEBOOK_EXTENSIONS: Record<string, string> = {
  python: ".py", python3: ".py", r: ".r", javascript: ".js", typescript: ".ts", bash: ".sh", sh: ".sh", zsh: ".zsh",
  ruby: ".rb", perl: ".pl", scala: ".scala", java: ".java", kotlin: ".kt", swift: ".swift", go: ".go", rust: ".rs",
  c: ".c", "c++": ".cpp", cpp: ".cpp", "c#": ".cs", csharp: ".cs", sql: ".sql", lua: ".lua", haskell: ".hs", groovy: ".groovy",
};

const cellSource = (cell: any): string | undefined =>
  typeof cell?.source === "string" ? cell.source : Array.isArray(cell?.source) ? cell.source.join("") : undefined;

function currentCell(cells: any[], cellId: unknown): any {
  if (typeof cellId !== "string") return undefined;
  const byId = cells.find((c) => c?.id === cellId);
  if (byId) return byId;
  const index = /^cell-(\d+)$/.exec(cellId);
  return index ? cells[Number(index[1])] : undefined;
}

type CellText = { extension: string; body: string };

function cellText(source: string, kernelExtension: string): CellText | undefined {
  if (!source.startsWith("%%")) return { extension: kernelExtension, body: source };
  const newline = source.indexOf("\n");
  const firstLine = newline === -1 ? source : source.slice(0, newline);
  if (!/^%%(sh|bash|script\s+(ba)?sh)(\s|$)/.test(firstLine)) return undefined;
  return { extension: ".sh", body: newline === -1 ? "" : source.slice(newline + 1) };
}

export function notebookNoComments(input: Record<string, any>, cwd: string): string | null {
  const mode = input.edit_mode ?? "replace";
  if (mode !== "replace" && mode !== "insert") return null;
  if (typeof input.notebook_path !== "string" || input.notebook_path === "" || typeof input.new_source !== "string") return null;
  const notebookPath = resolveLiteral(input.notebook_path, cwd);
  const raw = readExisting(notebookPath);
  if (!raw) return null;
  let notebook: any;
  try {
    notebook = JSON.parse(raw);
  } catch {
    return null;
  }
  const cells: any[] = Array.isArray(notebook?.cells) ? notebook.cells : [];
  const current = mode === "replace" ? currentCell(cells, input.cell_id) : undefined;
  if (mode === "replace" && current === undefined) return null;
  const cellType = input.cell_type ?? current?.cell_type;
  if (cellType !== "code") return null;
  const language = String(notebook?.metadata?.kernelspec?.language ?? notebook?.metadata?.language_info?.name ?? "python").toLowerCase();
  const kernelExtension = NOTEBOOK_EXTENSIONS[language];
  if (!kernelExtension) return null;
  const after = cellText(input.new_source, kernelExtension);
  if (!after) return null;
  const oldSource = current?.cell_type === "code" ? cellSource(current) : undefined;
  const old = oldSource === undefined ? undefined : cellText(oldSource, kernelExtension);
  const before = old?.extension === after.extension ? old.body : "";
  const extension = after.extension;
  const scratch = mkdtempSync(join(tmpdir(), "claude-no-comments-cell-"));
  try {
    const cellName = `notebook-cell${extension}`;
    const cellPath = join(scratch, cellName);
    writeFileSync(cellPath, before);
    const verdict = decide("write", { path: cellPath, content: after.body }, scratch, resolveLiteral);
    return verdict ? verdict.reason.split(cellName).join(`${notebookPath} (code cell)`) : null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const denyOutput = (reason: string) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

export function claudeNoComments(stdin: string, env: NodeJS.ProcessEnv): string | null {
  if (env.CLAUDE_NO_COMMENTS === "0") return null;
  const payload = JSON.parse(stdin);
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  if (payload.tool_name === "NotebookEdit") {
    const reason = notebookNoComments(payload.tool_input ?? {}, cwd);
    return reason === null ? null : denyOutput(reason);
  }
  const call = piCallFor(payload.tool_name, payload.tool_input ?? {}, cwd);
  if (!call) return null;
  const verdict = decide(call.tool, call.input, cwd, resolveLiteral);
  if (!verdict) return null;
  return denyOutput(verdict.reason);
}

if (import.meta.main) {
  try {
    const output = claudeNoComments(readFileSync(0, "utf8"), process.env);
    if (output !== null) process.stdout.write(`${output}\n`);
  } catch {
    process.exit(0);
  }
}
