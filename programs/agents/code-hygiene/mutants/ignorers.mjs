const LOG_LEVELS = new Set(["debug", "info", "warn", "warning", "trace", "verbose"]);
const LOGGER_OBJECTS = new Set(["log", "logger", "logging", "debugLog"]);
const QUIET_CONSOLE = new Set(["debug", "info", "trace", "warn", "time", "timeEnd", "timeLog", "group", "groupEnd", "table", "dir", "count"]);
const TIMER_CALLS = new Map([["setTimeout", 1], ["setInterval", 1], ["sleep", 0], ["delay", 0], ["wait", 0], ["sleepMs", 0]]);
const TIME_WORD = /(timeout|delay|interval|deadline|ttl|backoff|grace|poll|sleep|wait|throttle|debounce)/i;
const TIME_UNIT = /(?:[a-z0-9]Ms|_MS|_ms|Millis|Seconds?|Secs?|Minutes?|Mins|Hours?|_SECONDS?|_MINUTES?|_HOURS?)$/;
const CAPACITY_KEYS = new Set(["highWaterMark", "maxListeners", "bufferSize", "capacity"]);
const CLEANUP_CALLS = new Set(["closeSync", "close", "unref", "clearTimeout", "clearInterval", "clearImmediate", "destroy", "removeAllListeners", "disconnect", "release"]);
const TEMP_CLEANUP_CALLS = new Set(["rmSync", "unlinkSync", "rmdirSync", "rm", "unlink"]);
const ASSERT_CALLS = new Set(["assert", "invariant", "assertNever"]);
const OUTPUT_CALLS = new Set(["stdout", "stderr"]);
const ENCODINGS = new Set(["utf8", "utf-8", "utf16le", "latin1", "ascii", "base64", "hex", "binary"]);
const UPPER_SNAKE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^[A-Z]{2,}[0-9]*$/;
const PASS_THROUGH = new Set(["BinaryExpression", "LogicalExpression", "ConditionalExpression", "UnaryExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"]);
const MESSAGE_NODES = new Set(["StringLiteral", "TemplateLiteral"]);
const ARITHMETIC = new Set(["+", "-", "*", "/", "%", "**"]);
const SKIP_KEYS = new Set(["loc", "start", "end", "extra", "leadingComments", "trailingComments", "innerComments"]);

const isCall = (node) => node?.type === "CallExpression" || node?.type === "OptionalCallExpression";
const isMember = (node) => node?.type === "MemberExpression" || node?.type === "OptionalMemberExpression";
const propertyName = (node) => (node?.type === "Identifier" ? node.name : node?.type === "StringLiteral" ? node.value : undefined);

function calleeName(callee) {
  if (callee?.type === "Identifier") return callee.name;
  return isMember(callee) ? propertyName(callee.property) : undefined;
}

function objectName(callee) {
  if (!isMember(callee)) return undefined;
  const o = callee.object;
  if (o.type === "Identifier") return o.name;
  return isMember(o) ? propertyName(o.property) : undefined;
}

function statementCall(stmt) {
  if (stmt?.type !== "ExpressionStatement") return undefined;
  const e = stmt.expression.type === "AwaitExpression" ? stmt.expression.argument : stmt.expression;
  return isCall(e) ? e : undefined;
}

function isLoggingCall(call) {
  const name = calleeName(call.callee);
  const obj = objectName(call.callee);
  if (obj === "console") return QUIET_CONSOLE.has(name);
  return LOGGER_OBJECTS.has(obj) && LOG_LEVELS.has(name);
}

const ownCall = (path) => (isCall(path.node) ? path.node : statementCall(path.node));
const ownStatementCall = (path) => (isCall(path.node) && path.parentPath?.isExpressionStatement() ? path.node : statementCall(path.node));

const isCleanupCall = (call) => CLEANUP_CALLS.has(calleeName(call.callee));

function isAssertCall(call) {
  const name = calleeName(call.callee);
  const obj = objectName(call.callee);
  return (obj === undefined && ASSERT_CALLS.has(name)) || obj === "assert" || (obj === "console" && name === "assert");
}

const inFinally = (path) => Boolean(path.findParent((p) => p.isBlockStatement() && p.parentPath?.isTryStatement() && p.key === "finalizer"));
const isTempCleanup = (path, call) => TEMP_CLEANUP_CALLS.has(calleeName(call.callee)) && inFinally(path);

function quietStatement(path) {
  const call = statementCall(path.node);
  if (call) return isLoggingCall(call) || isCleanupCall(call) || isAssertCall(call) || isTempCleanup(path, call);
  if (path.isBlockStatement()) {
    const body = path.get("body");
    return body.length > 0 && body.every(quietStatement);
  }
  if (path.isIfStatement() && !path.node.alternate) return quietStatement(path.get("consequent"));
  return false;
}

function isNumericExpr(node) {
  if (!node) return false;
  if (node.type === "NumericLiteral") return true;
  if (node.type === "UnaryExpression" && node.operator === "-") return isNumericExpr(node.argument);
  if (node.type === "BinaryExpression" && ARITHMETIC.has(node.operator)) return isNumericExpr(node.left) && isNumericExpr(node.right);
  return node.type === "ParenthesizedExpression" && isNumericExpr(node.expression);
}

function slotName(path) {
  let p = path;
  while (p.parentPath && PASS_THROUGH.has(p.parentPath.node.type)) p = p.parentPath;
  const parent = p.parentPath;
  if (!parent) return undefined;
  const n = parent.node;
  if ((parent.isObjectProperty() || parent.isClassProperty()) && p.key === "value") return propertyName(n.key);
  if (parent.isVariableDeclarator() && p.key === "init" && n.id.type === "Identifier") return n.id.name;
  if (parent.isAssignmentPattern() && p.key === "right" && n.left.type === "Identifier") return n.left.name;
  if (parent.isAssignmentExpression() && p.key === "right") return n.left.type === "Identifier" ? n.left.name : calleeName(n.left);
  if (isCall(n) && p.listKey === "arguments") return TIMER_CALLS.get(calleeName(n.callee)) === p.key ? "timer delay" : undefined;
  return undefined;
}

const isTimeName = (name) => name === "timer delay" || TIME_WORD.test(name) || TIME_UNIT.test(name);

function isTopLevelConst(path) {
  const decl = path.parentPath;
  if (!decl?.isVariableDeclaration() || decl.node.kind !== "const") return false;
  const owner = decl.parentPath;
  return Boolean(owner?.isProgram() || (owner?.isExportNamedDeclaration() && owner.parentPath?.isProgram()));
}

function mentions(node, test) {
  if (!node || typeof node !== "object") return false;
  if (test(node)) return true;
  for (const [k, v] of Object.entries(node)) {
    if (SKIP_KEYS.has(k)) continue;
    if (Array.isArray(v) ? v.some((x) => mentions(x, test)) : mentions(v, test)) return true;
  }
  return false;
}

const isImportMeta = (node) => node?.type === "MetaProperty" && node.meta.name === "import" && node.property.name === "meta";
const isImportMetaMain = (node) => isMember(node) && isImportMeta(node.object) && ["main", "url", "filename"].includes(propertyName(node.property));
const isProcess = (node) => node?.type === "Identifier" && node.name === "process";
const isProcessArgvItem = (node) => isMember(node) && isMember(node.object) && isProcess(node.object.object) && propertyName(node.object.property) === "argv";
const isMainCheck = (node) => isImportMetaMain(node) || isProcessArgvItem(node);
const isEnvDefault = (path) => {
  const parent = path.parentPath;
  if (!parent?.isLogicalExpression() || path.key !== "right" || !["??", "||"].includes(parent.node.operator)) return false;
  return isMember(parent.node.left) && objectName(parent.node.left) === "env";
};
const isConstantValue = (node) => isNumericExpr(node) || node?.type === "BooleanLiteral";
const isUpperSnakeDeclarator = (path) => path.isVariableDeclarator() && path.node.id.type === "Identifier" && UPPER_SNAKE.test(path.node.id.name);
const isTuningConstant = (path) => isUpperSnakeDeclarator(path) && isTopLevelConst(path) && isConstantValue(path.node.init);

function isMessageArgument(path) {
  if (path.listKey !== "arguments" || !MESSAGE_NODES.has(path.node.type)) return false;
  const call = path.parentPath?.node;
  if (call?.type === "NewExpression") return call.callee.type === "Identifier" && /Error$/.test(call.callee.name);
  if (!isCall(call)) return false;
  const name = calleeName(call.callee);
  const obj = objectName(call.callee);
  return obj === "console" || OUTPUT_CALLS.has(name) || ((obj === "stdout" || obj === "stderr") && name === "write");
}

const isBareReturn = (node) => !node.argument || (node.argument.type === "Identifier" && node.argument.name === "undefined");

function lastInFunction(tryPath) {
  const block = tryPath?.parentPath;
  return Boolean(block?.isBlockStatement() && block.parentPath?.isFunction() && block.node.body.at(-1) === tryPath.node);
}

function doesNothingMore(catchPath) {
  const body = catchPath.node.body.body;
  if (body.length !== 1) return false;
  const only = body[0];
  if (only.type === "ContinueStatement") {
    if (only.label) return false;
    const tryPath = catchPath.parentPath;
    const block = tryPath.parentPath;
    return Boolean(block?.isBlockStatement() && block.parentPath?.isLoop() && block.node.body.at(-1) === tryPath.node);
  }
  if (only.type === "ReturnStatement") return isBareReturn(only) && lastInFunction(catchPath.parentPath);
  const e = only.type === "ExpressionStatement" ? only.expression : undefined;
  return e?.type === "AssignmentExpression" && e.operator === "=" && e.right.type === "Identifier" && e.right.name === "undefined";
}

export const RULES = [
  ["logging", "a debug, info or warning log call; tests do not check log lines", (path) => { const call = ownCall(path); return Boolean(call && isLoggingCall(call)); }],
  ["quiet-block", "a block or if made only of log, cleanup and assert statements", (path) => (path.isBlockStatement() || path.isIfStatement()) && quietStatement(path)],
  ["time-value", "a timeout, delay, interval or deadline number; tests use fake or short clocks", (path) => isNumericExpr(path.node) && !isNumericExpr(path.parentPath?.node) && isTimeName(slotName(path) ?? "")],
  ["env-default", "the default of an environment variable", isEnvDefault],
  ["tuning-constant", "a top-level UPPER_SNAKE number or boolean constant", isTuningConstant],
  ["capacity", "a buffer or capacity size hint", (path) => path.parentPath?.isObjectProperty() && path.key === "value" && CAPACITY_KEYS.has(propertyName(path.parentPath.node.key))],
  ["cleanup", "closing, unref or clearing a timer; tests rarely see it", (path) => { const call = ownStatementCall(path); return Boolean(call && isCleanupCall(call)); }],
  ["temp-cleanup", "removing temporary files in a finally block", (path) => { const call = ownStatementCall(path); return Boolean(call && isTempCleanup(path, call)); }],
  ["assert", "an assertion or invariant in production code", (path) => { const call = ownCall(path); return Boolean(call && isAssertCall(call)); }],
  ["main-guard", "the check that the file runs as a program", (path) => path.parentPath?.isIfStatement() && path.key === "test" && mentions(path.node, isMainCheck)],
  ["message-text", "the wording of an error or of text printed to the user", isMessageArgument],
  ["encoding", "an encoding name; low value as a test goal", (path) => path.isStringLiteral() && ENCODINGS.has(path.node.value.toLowerCase()) && (path.listKey === "arguments" || (path.parentPath?.isObjectProperty() && propertyName(path.parentPath.node.key) === "encoding"))],
  ["equivalent-catch", "a catch block that does only what leaving it does anyway", (path) => (path.isCatchClause() && doesNothingMore(path)) || (path.isBlockStatement() && path.parentPath?.isCatchClause() && doesNothingMore(path.parentPath))],
];

export const RULE_IDS = RULES.map(([id]) => id);

export function makeIgnorer(disabled) {
  const active = RULES.filter(([id]) => !disabled.has(id));
  return {
    shouldIgnore(path) {
      for (const [id, why, test] of active) if (test(path)) return `${id}: ${why}`;
      return undefined;
    },
  };
}

const disabledFromEnv = () => new Set((process.env.CODE_HYGIENE_MUTANT_DISABLE ?? "").split(",").filter(Boolean));

export const strykerPlugins = [{ kind: "Ignore", name: "code-hygiene", value: makeIgnorer(disabledFromEnv()) }];
