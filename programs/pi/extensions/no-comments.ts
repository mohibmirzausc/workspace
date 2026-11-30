import { readFileSync } from "node:fs";
import { basename, extname, relative, resolve } from "node:path";

type Syntax = {
  line: string[];
  hashNeedsSpace?: boolean;
  block?: [string, string];
  strings: string[];
  multiline: string[];
  escapes: boolean;
  heredoc?: boolean;
  yamlBlocks?: boolean;
  regex?: boolean;
};

const SLASH: Syntax = { line: ["//"], block: ["/*", "*/"], strings: ['"', "'", "`"], multiline: ["`"], escapes: true };
const SCRIPT: Syntax = { ...SLASH, regex: true };
const PYTHON: Syntax = { line: ["#"], strings: ['"""', "'''", '"', "'"], multiline: ['"""', "'''"], escapes: true };
const SHELL: Syntax = { line: ["#"], hashNeedsSpace: true, strings: ['"', "'"], multiline: ['"', "'"], escapes: true, heredoc: true };
const HASH: Syntax = { line: ["#"], hashNeedsSpace: true, strings: ['"', "'"], multiline: [], escapes: true };
const TERRAFORM: Syntax = { line: ["#", "//"], block: ["/*", "*/"], strings: ['"'], multiline: [], escapes: true, heredoc: true };
const YAML: Syntax = { ...HASH, yamlBlocks: true };
const TOML: Syntax = { line: ["#"], strings: ['"""', "'''", '"', "'"], multiline: ['"""', "'''"], escapes: true };
const NIX: Syntax = { line: ["#"], hashNeedsSpace: true, block: ["/*", "*/"], strings: ["''", '"'], multiline: ["''", '"'], escapes: true };
const DASH: Syntax = { line: ["--"], block: ["/*", "*/"], strings: ["'", '"'], multiline: [], escapes: false };
const CSS: Syntax = { line: [], block: ["/*", "*/"], strings: ['"', "'"], multiline: [], escapes: true };
const MARKUP: Syntax = { line: [], block: ["<!--", "-->"], strings: [], multiline: [], escapes: false };

const BY_EXTENSION: Record<string, Syntax> = {};
const register = (syntax: Syntax, extensions: string[]) => extensions.forEach((e) => (BY_EXTENSION[e] = syntax));
register(SCRIPT, [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
register(SLASH, [".go", ".java", ".kt", ".kts", ".scala", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rs", ".swift", ".groovy", ".gradle", ".proto", ".dart", ".jsonc"]);
register(PYTHON, [".py", ".pyi"]);
register(SHELL, [".sh", ".bash", ".zsh", ".envrc"]);
register(HASH, [".rb", ".pl", ".nu", ".r", ".cfg", ".conf", ".fish", ".mk"]);
register(TERRAFORM, [".tf", ".tfvars", ".hcl"]);
register(YAML, [".yaml", ".yml"]);
register(TOML, [".toml"]);
register(NIX, [".nix"]);
register(DASH, [".sql", ".lua", ".hs"]);
register(CSS, [".css", ".scss", ".less"]);
register(MARKUP, [".html", ".htm", ".xml", ".svg"]);

const BY_NAME: Record<string, Syntax> = { Dockerfile: HASH, Containerfile: HASH, Makefile: HASH, Justfile: HASH, ".envrc": SHELL };

const DIRECTIVES = [
  /^\/\/go:/,
  /^\/\/\s*\+build\b/,
  /@ts-(expect-error|ignore|check|nocheck)\b/,
  /\b(eslint|jshint|jscs|biome|deno-lint|prettier)-?(disable|enable|ignore)/i,
  /\bprettier-ignore\b/,
  /^\/\/\/\s*<reference\b/,
  /\bnolint\b/,
  /\bshellcheck\s+(disable|source|shell)=/,
  /#\s*type:\s*ignore\b/,
  /#\s*noqa\b/,
  /#\s*(pylint|mypy|pyright|ruff):/,
  /\bfmt:\s*(off|on|skip)\b/,
  /-\*-.*-\*-/,
  /\bSPDX-License-Identifier:/,
  /\bCopyright\b/,
  /^#\s*syntax\s*=/,
  /^#\s*yaml-language-server:/,
  /\b(tflint-ignore|checkov:skip|tfsec:ignore|trivy:ignore|nosec|NOSONAR|istanbul ignore|c8 ignore|pragma)\b/,
  /^\/\/\s*Code generated .* DO NOT EDIT\.$/,
  /^#\s*frozen_string_literal:/,
  /^#\s*v?\d+(\.\d+)*(\s|$)/,
  /^--> statement-breakpoint$/,
];

const REGEX_AFTER = /(^|[(,=:[!&|?{};+\-*%<>~^]|\b(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await))\s*$/;

function regexEnd(line: string, start: number): number | undefined {
  let inClass = false;
  for (let i = start + 1; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") i += 1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return i + 1;
  }
  return undefined;
}

export function syntaxFor(path: string): Syntax | undefined {
  return BY_NAME[basename(path)] ?? BY_EXTENSION[extname(path).toLowerCase()];
}

function heredocTerminator(code: string): { term: string; tabs: boolean } | undefined {
  const match = code.match(/<<(-|~)?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/);
  return match ? { term: match[3], tabs: match[1] !== undefined } : undefined;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

export function commentLines(text: string, path: string): string[] {
  const syntax = syntaxFor(path);
  if (!syntax) return [];
  const found: string[] = [];
  let inBlock = false;
  let inString: string | undefined;
  let heredoc: { term: string; tabs: boolean } | undefined;
  let yamlIndent: number | undefined;
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    if (heredoc) {
      const candidate = heredoc.tabs ? line.replace(/^\s+/, "") : line;
      if (candidate.trimEnd() === heredoc.term) heredoc = undefined;
      return;
    }
    if (yamlIndent !== undefined) {
      if (line.trim() === "" || indentOf(line) > yamlIndent) return;
      yamlIndent = undefined;
    }
    if (index === 0 && line.startsWith("#!")) return;
    let comment = "";
    let code = "";
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const close = line.indexOf(syntax.block![1], i);
        const end = close === -1 ? line.length : close + syntax.block![1].length;
        comment += line.slice(i, end);
        i = end;
        if (close !== -1) inBlock = false;
        continue;
      }
      if (inString !== undefined) {
        const delimiter = inString;
        if (syntax.escapes && delimiter.length === 1 && line[i] === "\\") {
          code += line.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (line.startsWith(delimiter, i)) {
          inString = undefined;
          code += delimiter;
          i += delimiter.length;
          continue;
        }
        code += line[i];
        i += 1;
        continue;
      }
      if (syntax.block && line.startsWith(syntax.block[0], i)) {
        inBlock = true;
        comment += syntax.block[0];
        i += syntax.block[0].length;
        continue;
      }
      const marker = syntax.line.find((m) => line.startsWith(m, i));
      if (marker && !(marker === "#" && syntax.hashNeedsSpace && i > 0 && !/\s/.test(line[i - 1]))) {
        comment += line.slice(i);
        break;
      }
      if (syntax.regex && line[i] === "/" && REGEX_AFTER.test(code)) {
        const end = regexEnd(line, i);
        if (end !== undefined) {
          code += line.slice(i, end);
          i = end;
          continue;
        }
      }
      const delimiter = syntax.strings.find((d) => line.startsWith(d, i));
      if (delimiter) {
        inString = delimiter;
        code += delimiter;
        i += delimiter.length;
        continue;
      }
      code += line[i];
      i += 1;
    }
    if (inString !== undefined && !syntax.multiline.includes(inString)) inString = undefined;
    if (syntax.heredoc && !inBlock) heredoc = heredocTerminator(code);
    if (syntax.yamlBlocks && /(^|:|-)\s*[|>][-+0-9]*\s*$/.test(code.trimEnd())) yamlIndent = indentOf(line);
    const trimmed = comment.trim();
    if (trimmed && !DIRECTIVES.some((d) => d.test(trimmed))) found.push(trimmed);
  });
  return found;
}

export function addedComments(before: string, after: string, path: string): string[] {
  const remaining = new Map<string, number>();
  for (const line of commentLines(before, path)) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of commentLines(after, path)) {
    const left = remaining.get(line) ?? 0;
    if (left > 0) remaining.set(line, left - 1);
    else added.push(line);
  }
  return added;
}

type Edit = { oldText: string; newText: string };

export function applyEdits(original: string, edits: Edit[]): string | undefined {
  const placed: { at: number; edit: Edit }[] = [];
  for (const edit of edits) {
    const at = original.indexOf(edit.oldText);
    if (at === -1) return undefined;
    placed.push({ at, edit });
  }
  placed.sort((a, b) => a.at - b.at);
  let out = "";
  let cursor = 0;
  for (const { at, edit } of placed) {
    if (at < cursor) return undefined;
    out += original.slice(cursor, at) + edit.newText;
    cursor = at + edit.oldText.length;
  }
  return out + original.slice(cursor);
}

function readOrEmpty(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

const SHOWN = 5;

function reason(path: string, lines: string[]): string {
  const count = `${lines.length} comment line${lines.length === 1 ? "" : "s"}`;
  const shown = lines.slice(0, SHOWN).map((l) => `  ${l}`).join("\n");
  const more = lines.length > SHOWN ? `\n  …and ${lines.length - SHOWN} more` : "";
  return [
    `no-comments: this change adds ${count} to ${path}:`,
    shown + more,
    "The team removes code comments: they go stale and mislead agents. Remove these lines and try again.",
    "Let names, small functions and tests say what the code does; put the why in the commit message or PR description.",
    "Deleting existing comments is fine; rewording one makes a new one.",
    "Allowed: lines a tool reads (shebang, //go:build, @ts-expect-error, eslint-disable, # shellcheck disable, # type: ignore, //nolint, licence headers).",
    "If a flagged line is not a comment (for example text in a string), tell the user.",
  ].join("\n");
}

export function decide(toolName: string, input: Record<string, any>, cwd: string): { block: true; reason: string } | undefined {
  if (toolName !== "write" && toolName !== "edit") return undefined;
  const rawPath = String(input.path ?? "");
  if (!rawPath || !syntaxFor(rawPath)) return undefined;
  const abs = resolve(cwd, rawPath);
  const before = readOrEmpty(abs);
  let after: string | undefined;
  if (toolName === "write") after = String(input.content ?? "");
  else {
    const edits: Edit[] = Array.isArray(input.edits) ? input.edits : [{ oldText: input.oldText, newText: input.newText }];
    if (edits.some((e) => typeof e?.oldText !== "string" || typeof e?.newText !== "string")) return undefined;
    after = applyEdits(before, edits);
  }
  if (after === undefined) return undefined;
  const added = addedComments(before, after, abs);
  if (added.length === 0) return undefined;
  const shownPath = relative(cwd, abs) || abs;
  return { block: true, reason: reason(shownPath.startsWith("..") ? abs : shownPath, added) };
}

export default function (pi: any) {
  if (process.env.PI_NO_COMMENTS === "0") return;
  pi.on("tool_call", async (event: any, ctx: any) => {
    try {
      return decide(event.toolName, event.input ?? {}, ctx.cwd ?? process.cwd());
    } catch {
      return undefined;
    }
  });
}
