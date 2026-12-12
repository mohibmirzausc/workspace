import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const script = join(import.meta.dirname, "statusline.sh");
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const run = (input: unknown) => {
  const result = spawnSync("bash", [script], { input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8" });
  return { status: result.status, stderr: result.stderr, raw: result.stdout, text: plain(result.stdout) };
};

test("a fresh session shows only the model and the folder", () => {
  const out = run({ model: { display_name: "Opus 5.5" }, workspace: { current_dir: "/r/memory", project_dir: "/r/memory" }, context_window: { used_percentage: null, total_input_tokens: 0, context_window_size: 1000000 }, cost: { total_cost_usd: 0 } });
  assert.equal(out.status, 0);
  assert.equal(out.text, "[Opus 5.5] • memory");
});

test("keeps the s in Opus and drops a leading Claude", () => {
  assert.match(run({ model: { display_name: "Claude Opus 5.5" }, cwd: "/x" }).text, /^\[Opus 5\.5\]/);
});

test("a working session shows context, changes, tokens and cost, in that order", () => {
  const out = run({
    model: { display_name: "Opus 5.5" },
    workspace: { current_dir: "/r/ws/programs/claude", project_dir: "/r/ws" },
    context_window: { used_percentage: 62.4, total_input_tokens: 1234567, total_output_tokens: 48210, context_window_size: 1000000 },
    cost: { total_cost_usd: 3.4567, total_lines_added: 120, total_lines_removed: 8 },
  });
  assert.equal(out.text, "[Opus 5.5] 62% • programs/claude • +120 -8 • ↑1.2M ↓48k • $3.46");
});

test("context percent falls back to input tokens over the real window size", () => {
  assert.match(run({ cwd: "/x", context_window: { used_percentage: null, total_input_tokens: 150000, context_window_size: 1000000 } }).text, /\] 15% •/);
});

test("rate limits show at the end when Claude sends them", () => {
  const out = run({ model: { display_name: "Haiku 5.5" }, cwd: "/x/y", context_window: { used_percentage: 9, total_input_tokens: 34031, total_output_tokens: 80 }, cost: { total_cost_usd: 0.006974 }, rate_limits: { five_hour: { used_percentage: 23.2 }, seven_day: { used_percentage: 84 } } });
  assert.equal(out.text, "[Haiku 5.5] 9% • y • ↑34k ↓80 • $0.01 • 5h 23% 7d 84%");
  assert.match(out.raw, /\x1b\[36m23%/);
  assert.match(out.raw, /\x1b\[31m84%/);
});

test("context colour: cyan below 50, yellow from 50, red from 75", () => {
  const at = (p: number) => run({ cwd: "/x", context_window: { used_percentage: p } }).raw;
  assert.match(at(49), /\x1b\[36m49%/);
  assert.match(at(50), /\x1b\[33m50%/);
  assert.match(at(75), /\x1b\[31m75%/);
});

test("bad input still prints a line and exits 0", () => {
  const out = run("not json");
  assert.equal(out.status, 0);
  assert.equal(out.stderr, "");
  assert.equal(out.text, "[?] • ?");
});
