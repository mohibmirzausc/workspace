import { writeFileSync } from "node:fs";

export const OVER_BUDGET_EXIT = 75;

export const KEEP_ORDER = [
  "ConditionalExpression",
  "LogicalOperator",
  "EqualityOperator",
  "ArrayDeclaration",
  "ArithmeticOperator",
  "MethodExpression",
  "Regex",
  "ArrowFunction",
  "OptionalChaining",
  "AssignmentOperator",
  "BooleanLiteral",
  "UnaryOperator",
  "BlockStatement",
  "CallExpression",
  "StringLiteral",
  "UpdateOperator",
  "ObjectLiteral",
];

const STRING_RANK = KEEP_ORDER.indexOf("StringLiteral");
const keepRank = (mutator) => (KEEP_ORDER.includes(mutator) ? KEEP_ORDER.indexOf(mutator) : STRING_RANK - 0.5);

export function chooseMutators(byMutator, testMs, workers, budgetMs) {
  const estimate = (count) => Math.round((count * testMs) / workers);
  const names = Object.keys(byMutator).sort((a, b) => keepRank(a) - keepRank(b) || a.localeCompare(b));
  const total = names.reduce((n, m) => n + byMutator[m], 0);
  const estimateMs = estimate(total);
  if (!(budgetMs > 0) || estimateMs <= budgetMs) return { over: false, estimateMs, keep: names, drop: [], keptMutants: total, keptMs: estimateMs };
  const keep = [];
  let kept = 0;
  for (const m of names) {
    if (estimate(kept + byMutator[m]) > budgetMs) break;
    kept += byMutator[m];
    keep.push(m);
  }
  return { over: true, estimateMs, keep, drop: names.filter((m) => !keep.includes(m)), keptMutants: kept, keptMs: estimate(kept) };
}

export function budgetReporter(env) {
  let testMs = 0;
  return {
    onDryRunCompleted({ timing }) {
      testMs = timing.net + timing.overhead;
    },
    onMutationTestingPlanReady({ mutantPlans }) {
      if (!env.CODE_HYGIENE_MUTANT_PLAN) return;
      const byMutator = {};
      for (const p of mutantPlans) if (p.plan === "Run") byMutator[p.mutant.mutatorName] = (byMutator[p.mutant.mutatorName] ?? 0) + 1;
      writeFileSync(env.CODE_HYGIENE_MUTANT_PLAN, JSON.stringify({ testMs, byMutator }));
      const choice = chooseMutators(byMutator, testMs, Number(env.CODE_HYGIENE_MUTANT_WORKERS) || 1, Number(env.CODE_HYGIENE_MUTANT_BUDGET_MS) || 0);
      if (choice.over) process.exit(OVER_BUDGET_EXIT);
    },
  };
}

export const strykerPlugins = [{ kind: "Reporter", name: "code-hygiene-budget", value: budgetReporter(process.env) }];
