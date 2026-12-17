import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";

type Heredoc = "shell" | "strict";

type Syntax = {
  line: string[];
  block?: [string, string];
  strings: string[];
  multiline: string[];
  escapes: boolean;
  noEscapeIn?: string[];
  hashNeedsSpace?: boolean;
  notAfter?: string;
  dashNeedsWord?: boolean;
  heredoc?: Heredoc;
  yaml?: boolean;
  regex?: boolean;
  charLiteral?: boolean;
  nixEscapes?: boolean;
  docstrings?: boolean;
};

const C_LIKE: Syntax = { line: ["//"], block: ["/*", "*/"], strings: ['"'], multiline: [], escapes: true, notAfter: ":", charLiteral: true };
const SCRIPT: Syntax = { line: ["//"], block: ["/*", "*/"], strings: ['"', "'", "`"], multiline: ["`"], escapes: true, notAfter: ":", regex: true };
const GO: Syntax = { ...C_LIKE, strings: ['"', "`"], multiline: ["`"], noEscapeIn: ["`"] };
const TEXT_BLOCKS: Syntax = { ...C_LIKE, strings: ['"""', '"'], multiline: ['"""'] };
const GROOVY: Syntax = { ...C_LIKE, strings: ['"""', "'''", '"', "'"], multiline: ['"""', "'''"], charLiteral: false };
const PYTHON: Syntax = { line: ["#"], strings: ['"""', "'''", '"', "'"], multiline: ['"""', "'''"], escapes: true, docstrings: true };
const SHELL: Syntax = { line: ["#"], hashNeedsSpace: true, strings: ['"', "'"], multiline: ['"', "'"], escapes: true, noEscapeIn: ["'"], heredoc: "shell" };
const HASH: Syntax = { line: ["#"], hashNeedsSpace: true, strings: ['"', "'"], multiline: [], escapes: true };
const RUBY: Syntax = { ...HASH, heredoc: "strict" };
const TERRAFORM: Syntax = { line: ["#", "//"], block: ["/*", "*/"], strings: ['"'], multiline: [], escapes: true, notAfter: ":", heredoc: "strict" };
const YAML: Syntax = { ...HASH, multiline: ['"', "'"], noEscapeIn: ["'"], yaml: true };
const TOML: Syntax = { line: ["#"], strings: ['"""', "'''", '"', "'"], multiline: ['"""', "'''"], escapes: true };
const NIX: Syntax = { line: ["#"], hashNeedsSpace: true, block: ["/*", "*/"], strings: ["''", '"'], multiline: ["''", '"'], escapes: true, noEscapeIn: ["''"], nixEscapes: true };
const SQL: Syntax = { line: ["--"], block: ["/*", "*/"], strings: ["'", '"'], multiline: [], escapes: false };
const LUA: Syntax = { line: ["--"], block: ["--[[", "]]"], strings: ['"', "'"], multiline: [], escapes: true };
const HASKELL: Syntax = { line: ["--"], block: ["{-", "-}"], strings: ['"'], multiline: [], escapes: true, dashNeedsWord: true };
const CSS: Syntax = { line: [], block: ["/*", "*/"], strings: ['"', "'"], multiline: [], escapes: true };
const SCSS: Syntax = { ...CSS, line: ["//"], notAfter: ":(" };
const MARKUP: Syntax = { line: [], block: ["<!--", "-->"], strings: [], multiline: [], escapes: false };

const BY_EXTENSION: Record<string, Syntax> = {};
const register = (syntax: Syntax, extensions: string[]) => extensions.forEach((e) => (BY_EXTENSION[e] = syntax));
register(SCRIPT, [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
register(GO, [".go"]);
register(C_LIKE, [".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rs", ".proto", ".jsonc"]);
register(TEXT_BLOCKS, [".java", ".kt", ".kts", ".scala", ".swift"]);
register(GROOVY, [".groovy", ".gradle", ".dart"]);
register(PYTHON, [".py", ".pyi"]);
register(SHELL, [".sh", ".bash", ".zsh", ".bats", ".envrc"]);
register(HASH, [".nu", ".r", ".cfg", ".conf", ".fish", ".mk"]);
register(RUBY, [".rb", ".pl", ".pm"]);
register(TERRAFORM, [".tf", ".tfvars", ".hcl"]);
register(YAML, [".yaml", ".yml"]);
register(TOML, [".toml"]);
register(NIX, [".nix"]);
register(SQL, [".sql"]);
register(LUA, [".lua"]);
register(HASKELL, [".hs"]);
register(CSS, [".css"]);
register(SCSS, [".scss", ".less"]);
register(MARKUP, [".html", ".htm", ".xml", ".svg"]);

const BY_NAME: Record<string, Syntax> = { Dockerfile: HASH, Containerfile: HASH, Makefile: HASH, Justfile: HASH, ".envrc": SHELL };

const INTERPRETERS: [RegExp, Syntax][] = [
  [/\b(ba|z|da|k)?sh\b/, SHELL],
  [/\bpython[0-9.]*\b/, PYTHON],
  [/\b(ruby|perl)\b/, RUBY],
  [/\b(node|deno|bun|tsx|ts-node)\b/, SCRIPT],
];

const WHOLE = [
  /^#!\s*nix-shell\b/,
  /^\/\/\/\s*<reference\b/,
  /^\{-#.*#-\}$/,
  /^\/\/go:/,
  /^\/\/(lint:ignore|export|line)\b/,
  /^\/\/\s*\+build\b/,
  /^\/\*\s*(global|globals|exported)\s[^*]*\*\/$/,
  /^\/\*\s*eslint\s+[\w@/-]+\s*:.*\*\/$/,
];

const BODY = [
  /^@ts-(expect-error|ignore|check|nocheck)\b/,
  /^(eslint|jshint|jscs)-(disable|enable|env)\b/,
  /^jshint\s/,
  /^(biome-ignore|deno-lint-ignore|prettier-ignore)\b/,
  /^nolint(nextline|begin|end)?(:[\w,-]+|\([^)]*\))?(\s+\/\/.*)?$/i,
  /^shellcheck\s+(disable|enable|source|shell)=/,
  /^type:\s*ignore\b/,
  /^noqa\b/,
  /^(pylint|mypy|pyright|ruff|isort|flake8|cspell|rubocop|swiftlint|yamllint):/,
  /^(yamllint|rubocop|swiftlint)\s+(disable|enable)/,
  /^fmt:\s*(off|on|skip)\b/,
  /^-\*-.*-\*-$/,
  /^vim?:/,
  /^SPDX-License-Identifier:/,
  /^Copyright\b/,
  /^syntax\s*=/,
  /^yaml-language-server:/,
  /^hadolint\s+(ignore|shell)=/,
  /^(tflint-ignore|checkov:skip|tfsec:ignore|trivy:ignore|#?nosec|NOSONAR|istanbul ignore|[cv]8 ignore)\b/,
  /^clang-format\s+(on|off)\b/,
  /^@(vitest|jest)-environment\b/,
  /^#(end)?region\b/,
  /^renovate:/,
  /^pragma\b/,
  /^#cgo\b/,
  /^[#@]__(PURE|NO_SIDE_EFFECTS)__$/,
  /^webpack[A-Z]\w*:/,
  /^@vite-ignore$/,
  /^@(type|satisfies)\s*\{.*\}$/,
  /^Code generated .* DO NOT EDIT\.$/,
  /^frozen_string_literal:/,
  /^> statement-breakpoint$/,
];

const VERSION_PIN = /^v?\d+(\.\d+)*([-+.\w]*)?(\s+\([^)]*\))?$/;

function isDirective(segment: string, code: string, syntax: Syntax): boolean {
  if (WHOLE.some((p) => p.test(segment))) return true;
  const body = segment
    .replace(/^(\/\/\/?|\/\*+|#!?|--(\[\[)?|<!--|\{-)\s*/, "")
    .replace(/\s*(\*\/|-->|-\}|\]\])$/, "");
  if (BODY.some((p) => p.test(body))) return true;
  return syntax.yaml === true && /@\S+\s*$/.test(code) && VERSION_PIN.test(body);
}

export function syntaxFor(path: string, text = ""): Syntax | undefined {
  const known = BY_NAME[basename(path)] ?? BY_EXTENSION[extname(path).toLowerCase()];
  if (known || extname(path) !== "" || !text.startsWith("#!")) return known;
  const shebang = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
  return INTERPRETERS.find(([p]) => p.test(shebang))?.[1];
}

const SHELL_HEREDOC = /(?<!<)<<(?![<=])(-)?\s*\\?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/;
const STRICT_HEREDOC = /(?<!<)<<([-~]?)(['"]?)([A-Z_][A-Z0-9_]*)\2/;

function heredocStart(code: string, kind: Heredoc): { term: string; indented: boolean } | undefined {
  const match = code.match(kind === "shell" ? SHELL_HEREDOC : STRICT_HEREDOC);
  if (!match || match.index === undefined) return undefined;
  const before = code.slice(0, match.index);
  if ((before.match(/\(\(/g) ?? []).length > (before.match(/\)\)/g) ?? []).length) return undefined;
  return { term: match[3], indented: match[1] !== undefined && match[1] !== "" };
}

const REGEX_AFTER = /(?:[(,=:[!&|?{};+\-*%>~^]|\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await))$/;
const REGEX_SCAN_LIMIT = 1000;

function regexEnd(line: string, start: number): number | undefined {
  let inClass = false;
  const stop = Math.min(line.length, start + REGEX_SCAN_LIMIT);
  for (let i = start + 1; i < stop; i++) {
    const c = line[i];
    if (c === "\\") i += 1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return i + 1;
  }
  return undefined;
}

const CHAR_LITERAL = /^'(\\.[^'\n]{0,9}|[^\\'\n])'/;
const HASKELL_SYMBOL = /[!#$%&*+./<=>?@\\^|~:]/;

function blockParentIndent(line: string): number {
  const prefix = line.match(/^(\s*(?:-\s+)*)/)?.[0] ?? "";
  if (/^(?:[&!]\S*\s+)*[|>]/.test(line.slice(prefix.length)) && prefix.includes("-")) return prefix.trimEnd().length - 1;
  return prefix.length;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

const bracketBalance = (code: string) => (code.match(/[([{]/g) ?? []).length - (code.match(/[)\]}]/g) ?? []).length;

function scan(text: string, syntax: Syntax): string[] {
  const found: string[] = [];
  let inBlock = false;
  let inString: string | undefined;
  let inDoc = false;
  let expectDoc = syntax.docstrings === true;
  let pendingDoc: string[] = [];
  let header = false;
  let headerDepth = 0;
  let heredoc: { term: string; indented: boolean } | undefined;
  let yamlIndent: number | undefined;
  const templates: number[] = [];
  text.split("\n").forEach((rawLine, index) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (heredoc) {
      const candidate = heredoc.indented ? line.trimStart() : line;
      if (candidate.trimEnd() === heredoc.term) heredoc = undefined;
      return;
    }
    if (yamlIndent !== undefined) {
      if (line.trim() === "" || indentOf(line) > yamlIndent) return;
      yamlIndent = undefined;
    }
    if (index === 0 && line.startsWith("#!")) return;
    const segments: string[] = [];
    let segment = "";
    let code = "";
    let tail = "";
    let regexFailures = 0;
    let sawCode = false;
    let docLine = inDoc;
    let docEnd: number | undefined;
    let bare = "";
    const closeSegment = () => {
      if (segment.trim()) segments.push(segment.trim());
      segment = "";
    };
    const addCode = (s: string) => {
      code += s;
      tail = (tail + s).slice(-32);
      if (s.trim()) sawCode = true;
    };
    const take = (s: string) => (inDoc ? (segment += s) : addCode(s));
    const closeDoc = () => {
      if (segment.trim()) pendingDoc.push(segment.trim());
      segment = "";
    };
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const closer = syntax.block![1];
        const close = line.indexOf(closer, i);
        const end = close === -1 ? line.length : close + closer.length;
        segment += line.slice(i, end);
        i = end;
        if (close !== -1) {
          inBlock = false;
          closeSegment();
        }
        continue;
      }
      if (inString !== undefined) {
        const delimiter = inString;
        if (syntax.nixEscapes && delimiter === "''" && (line.startsWith("''$", i) || line.startsWith("'''", i))) {
          addCode(line.slice(i, i + 3));
          i += 3;
          continue;
        }
        if (syntax.nixEscapes && delimiter === "''" && line.startsWith("''\\", i)) {
          addCode(line.slice(i, i + 4));
          i += 4;
          continue;
        }
        if (syntax.regex && delimiter === "`" && line.startsWith("${", i)) {
          templates.push(0);
          inString = undefined;
          addCode("${");
          i += 2;
          continue;
        }
        if (syntax.escapes && !syntax.noEscapeIn?.includes(delimiter) && line[i] === "\\") {
          take(line.slice(i, i + 2));
          i += 2;
          continue;
        }
        if (line.startsWith(delimiter, i)) {
          inString = undefined;
          take(delimiter);
          i += delimiter.length;
          if (inDoc) {
            inDoc = false;
            expectDoc = false;
            closeDoc();
            docEnd = code.length;
          }
          continue;
        }
        take(line[i]);
        i += 1;
        continue;
      }
      if (syntax.block && line.startsWith(syntax.block[0], i)) {
        inBlock = true;
        segment += syntax.block[0];
        i += syntax.block[0].length;
        continue;
      }
      const marker = syntax.line.find((m) => line.startsWith(m, i));
      if (marker && isLineComment(line, i, marker, syntax)) {
        segment += line.slice(i);
        closeSegment();
        break;
      }
      if (syntax.regex && regexFailures < 32 && line[i] === "/" && (!sawCode || REGEX_AFTER.test(tail.trimEnd()))) {
        const end = regexEnd(line, i);
        if (end === undefined) regexFailures += 1;
        if (end !== undefined) {
          addCode(line.slice(i, end));
          i = end;
          continue;
        }
      }
      if (syntax.charLiteral && line[i] === "'") {
        const literal = line.slice(i, i + 14).match(CHAR_LITERAL);
        const length = literal ? literal[0].length : 1;
        addCode(line.slice(i, i + length));
        i += length;
        continue;
      }
      const delimiter = syntax.strings.find((d) => line.startsWith(d, i));
      if (delimiter && syntax.docstrings && expectDoc && /^[rRuU]?$/.test(code.trim())) {
        segment = code.trim() + delimiter;
        code = "";
        inString = delimiter;
        inDoc = true;
        docLine = true;
        i += delimiter.length;
        continue;
      }
      if (delimiter && (!syntax.yaml || /(^|[:\-[,{?])$/.test(tail.trimEnd()) || !sawCode)) {
        inString = delimiter;
        addCode(delimiter);
        i += delimiter.length;
        continue;
      }
      if (templates.length > 0 && line[i] === "{") templates[templates.length - 1] += 1;
      if (templates.length > 0 && line[i] === "}") {
        if (templates[templates.length - 1] === 0) {
          templates.pop();
          inString = "`";
        } else templates[templates.length - 1] -= 1;
      }
      bare += line[i];
      addCode(line[i]);
      i += 1;
    }
    if (inDoc) closeDoc();
    if (inBlock) closeSegment();
    if (docEnd !== undefined) {
      const rest = code.slice(docEnd).trim();
      if (rest === "" || rest.startsWith(";")) found.push(...pendingDoc);
      pendingDoc = [];
    }
    if (inString !== undefined && !syntax.multiline.includes(inString)) inString = undefined;
    if (inString === undefined) inDoc = false;
    if (syntax.docstrings && !docLine && inString === undefined && code.trim() !== "") {
      const statement = code.trim();
      if (!header && /^(async\s+def|def|class)\b/.test(statement)) {
        header = true;
        headerDepth = 0;
      }
      if (header) headerDepth += bracketBalance(bare);
      expectDoc = header && headerDepth <= 0 && statement.endsWith(":");
      if (header && headerDepth <= 0) header = false;
    }
    if (syntax.heredoc && !inBlock && inString === undefined) heredoc = heredocStart(code, syntax.heredoc);
    if (syntax.yaml && /(^|:|-)\s*(?:[&!]\S*\s+)*[|>][-+0-9]*$/.test(code.trimEnd())) yamlIndent = blockParentIndent(line);
    for (const s of segments) if (!isDirective(s, code, syntax)) found.push(s);
  });
  return found;
}

function isLineComment(line: string, i: number, marker: string, syntax: Syntax): boolean {
  const previous = i > 0 ? line[i - 1] : "";
  if (marker === "#" && syntax.hashNeedsSpace && i > 0 && !/\s/.test(previous)) return false;
  if (marker === "//" && previous !== "" && syntax.notAfter?.includes(previous)) return false;
  if (marker === "--" && syntax.dashNeedsWord) {
    let j = i + 2;
    while (line[j] === "-") j += 1;
    if (j < line.length && HASKELL_SYMBOL.test(line[j])) return false;
  }
  return true;
}

export function commentLines(text: string, path: string): string[] {
  const syntax = syntaxFor(path, text);
  return syntax ? scan(text, syntax) : [];
}

export function addedComments(before: string, after: string, path: string): string[] {
  const syntax = syntaxFor(path, after || before);
  if (!syntax) return [];
  const remaining = new Map<string, number>();
  for (const line of scan(before, syntax)) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of scan(after, syntax)) {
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

const toLF = (text: string) => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

function fuzzy(text: string): string {
  return text
    .normalize("NFKC")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export function resolveLikePi(rawPath: string, cwd: string): string {
  let path = rawPath.replace(UNICODE_SPACES, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = homedir();
  else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

export const MAX_BYTES = 2_000_000;

export function readExisting(path: string): string | undefined {
  let stats;
  try {
    stats = statSync(path);
  } catch (error: any) {
    return error?.code === "ENOENT" ? "" : undefined;
  }
  if (!stats.isFile() || stats.size > MAX_BYTES) return undefined;
  return readFileSync(path, "utf8");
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
    "Leave existing comments as they are: do not delete or reword them to get past this check (a reworded comment counts as new).",
    "Lines a tool reads are allowed when the comment is only the directive (shebang, //go:build, @ts-expect-error, eslint-disable, # shellcheck disable=, # type: ignore, //nolint, licence headers).",
    "Python docstrings count as comments: remove a new docstring the same way.",
    "If a flagged line is not a comment (for example text in a string), tell the user.",
  ].join("\n");
}

function editsOf(input: Record<string, any>): Edit[] | undefined {
  const edits: unknown[] = Array.isArray(input.edits) ? [...input.edits] : [];
  if (typeof input.oldText === "string" && typeof input.newText === "string") edits.push({ oldText: input.oldText, newText: input.newText });
  if (edits.length === 0) return undefined;
  if (edits.some((e: any) => typeof e?.oldText !== "string" || typeof e?.newText !== "string")) return undefined;
  return (edits as Edit[]).map((e) => ({ oldText: toLF(e.oldText), newText: toLF(e.newText) }));
}

export function decide(
  toolName: string,
  input: Record<string, any>,
  cwd: string,
  resolvePath: (rawPath: string, cwd: string) => string = resolveLikePi,
): { block: true; reason: string } | undefined {
  if (toolName !== "write" && toolName !== "edit") return undefined;
  const rawPath = String(input.path ?? "");
  if (!rawPath) return undefined;
  const abs = resolvePath(rawPath, cwd);
  const existing = readExisting(abs);
  if (existing === undefined) return undefined;
  let before = toLF(existing.replace(/^\uFEFF/, ""));
  let after: string | undefined;
  if (toolName === "write") {
    after = toLF(String(input.content ?? "").replace(/^\uFEFF/, ""));
  } else {
    const edits = editsOf(input);
    if (!edits) return undefined;
    after = applyEdits(before, edits);
    if (after === undefined) {
      before = fuzzy(before);
      after = applyEdits(before, edits.map((e) => ({ oldText: fuzzy(e.oldText), newText: e.newText })));
    }
  }
  if (after === undefined || after.length > MAX_BYTES) return undefined;
  if (!syntaxFor(abs, after || before)) return undefined;
  const added = addedComments(before, after, abs);
  if (added.length === 0) return undefined;
  const shownPath = relative(cwd, abs);
  return { block: true, reason: reason(shownPath && !shownPath.startsWith("..") ? shownPath : abs, added) };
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
