import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextPercent, readMemIdentity, render, shortCount } from "./statusline.ts";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const entry = join(import.meta.dirname, "statusline.ts");
const SESSION = "S01M9EHX6SF7H8F3JRJGY4RDV1H";

test("shows model, effort, place, branch, context, lines and memory identity", () => {
  const line = render(
    {
      model: { display_name: "Opus 5.5" },
      effort: { level: "high" },
      workspace: { current_dir: "/r/repo/src/lib", project_dir: "/r/repo" },
      context_window: { used_percentage: 42 },
      cost: { total_lines_added: 12, total_lines_removed: 3 },
    },
    { branch: "main", dirty: true },
    { agent: "claude-mohib", session: SESSION },
  );
  assert.equal(plain(line), "Opus 5.5 high │ repo/src/lib main* │ ctx 42% │ +12 -3 │ mem claude-mohib·DV1H");
});

test("keeps the full model name", () => {
  assert.match(plain(render({ model: { display_name: "Opus 5.5" }, cwd: "/x" })), /^Opus 5\.5 │ x$/);
});

test("context percent comes from used_percentage, else from tokens over the window size", () => {
  assert.equal(contextPercent({ context_window: { used_percentage: 12.6 } }), 13);
  assert.equal(contextPercent({ context_window: { used_percentage: null, total_input_tokens: 150000, context_window_size: 1000000 } }), 15);
  assert.equal(contextPercent({ context_window: { used_percentage: null, total_input_tokens: 0, context_window_size: 1000000 } }), undefined);
  assert.equal(contextPercent({}), undefined);
});

test("context colour: cyan below 50, yellow from 50, red from 75", () => {
  const at = (p: number) => render({ cwd: "/x", context_window: { used_percentage: p } });
  assert.match(at(49), /\x1b\[36mctx 49%/);
  assert.match(at(50), /\x1b\[33mctx 50%/);
  assert.match(at(75), /\x1b\[31mctx 75%/);
});

test("leaves out empty parts", () => {
  assert.equal(plain(render({ model: { id: "claude-x" }, cwd: "/a/b", cost: { total_lines_added: 0, total_lines_removed: 0 } })), "claude-x │ b");
});

test("memory identity from the .json record, then from the bare mapping file", () => {
  const home = mkdtempSync(join(tmpdir(), "statusline-mem-"));
  const dir = join(home, ".mem", "claude-sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "aaa.json"), JSON.stringify({ agent: "claude-mohib", session: SESSION }));
  writeFileSync(join(dir, "bbb"), `${SESSION}\n`);
  writeFileSync(join(dir, "ccc"), "not a session");
  assert.deepEqual(readMemIdentity("aaa", { MEM_HOME: home }), { agent: "claude-mohib", session: SESSION });
  assert.deepEqual(readMemIdentity("bbb", { MEM_HOME: home, MEM_AGENT: "claude-x" }), { agent: "claude-x", session: SESSION });
  assert.equal(readMemIdentity("ccc", { MEM_HOME: home }), undefined);
  assert.equal(readMemIdentity("../etc", { MEM_HOME: home }), undefined);
  assert.equal(readMemIdentity(undefined, { MEM_HOME: home }), undefined);
});

test("bad stdin still prints a line and exits 0", () => {
  const run = spawnSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", entry], { input: "not json", encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.equal(run.stderr, "");
  assert.ok(run.stdout.length > 0);
});

test("tokens, cost and plan limits come last, after the memory identity", () => {
  const line = render(
    {
      model: { display_name: "Haiku 5.5" },
      cwd: "/x/y",
      context_window: { used_percentage: 9, total_input_tokens: 34031, total_output_tokens: 80 },
      cost: { total_cost_usd: 0.006974 },
      rate_limits: { five_hour: { used_percentage: 23.2 }, seven_day: { used_percentage: 84 } },
    },
    undefined,
    { agent: "claude-mohib", session: SESSION },
  );
  assert.equal(plain(line), "Haiku 5.5 │ y │ ctx 9% │ mem claude-mohib·DV1H │ ↑34k ↓80 │ $0.01 │ 5h 23% 7d 84%");
  assert.match(line, /\x1b\[36m23%/);
  assert.match(line, /\x1b\[31m84%/);
});

test("no plan limits part when Claude does not send rate_limits", () => {
  assert.doesNotMatch(plain(render({ cwd: "/x", cost: { total_cost_usd: 1 } })), /5h|7d/);
});

test("token counts shorten to k and M", () => {
  assert.equal(shortCount(80), "80");
  assert.equal(shortCount(34031), "34k");
  assert.equal(shortCount(1234567), "1.2M");
});
