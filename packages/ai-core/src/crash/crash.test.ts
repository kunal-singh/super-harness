import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AgentState } from "../durable.ts";

// Raise CRASH_RUNS to look for rare failures: CRASH_RUNS=200 pnpm test
const RUNS = Number(process.env["CRASH_RUNS"] ?? 8);
const PARALLEL = 8;
const folder = mkdtempSync(join(tmpdir(), "super-harness-crash-"));
after(() => {
  rmSync(folder, { recursive: true });
});

interface Options {
  prompt?: string;
  env?: Record<string, string>;
  /** Kill the process this long after it reports the event. Without it, the run finishes. */
  kill?: { on: string; afterMs: number };
}

/** Runs the agent once. Resolves to its final state, or undefined if it was killed first. */
async function run(name: string, { prompt, env, kill }: Options): Promise<AgentState | undefined> {
  const args = [join(import.meta.dirname, "child.ts"), join(folder, `${name}.sqlite`)];
  const child = spawn(
    process.execPath,
    [...args, join(folder, `${name}.log`), ...(prompt ? [prompt] : [])],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += String(chunk)));
  const exit = new Promise<string | null>((resolve) => {
    child.once("close", (_code, signal) => {
      resolve(signal);
    });
  });
  let state: AgentState | undefined;
  for await (const line of createInterface({ input: child.stdout })) {
    if (line.startsWith("end ")) state = JSON.parse(line.slice(4)) as AgentState;
    if (line === kill?.on) void sleep(kill.afterMs).then(() => child.kill("SIGKILL"));
  }
  const signal = await exit;
  assert.ok(state ?? signal === "SIGKILL", `${name} failed on its own: ${errors}`);
  return state;
}

async function repeat(name: string, scenario: (name: string) => Promise<void>): Promise<void> {
  let started = 0;
  const worker = async () => {
    while (started < RUNS) await scenario(`${name}-${String(started++)}`);
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
}

const toolRuns = (name: string) => {
  const log = join(folder, `${name}.log`);
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;
};
const random = (maxMs: number) => Math.random() * maxMs;

for (const persistMs of ["1000", "0"]) {
  void test(`killed mid-answer, saving every ${persistMs} ms: resumes and stays readable`, async (context) => {
    let partials = 0;
    await repeat(`answer-${persistMs}`, async (name) => {
      const env = { PERSIST_MS: persistMs };
      const kill = () => ({ on: "streaming", afterMs: random(1300) });
      await run(name, { prompt: "hello", env, kill: kill() });
      await run(name, { env, kill: kill() });
      const state = await run(name, { env });
      assert.equal(state?.status, "idle");
      assert.match(state.messages.at(-1)?.text ?? "", /^Sentence 1\. .* Sentence 60\.$/);
      partials += state.messages.filter(({ cutOff, text }) => cutOff && text !== "").length;
    });
    // Without a stored partial answer, the kills missed the case this test is about.
    context.diagnostic(`${String(partials)} partial answers survived a kill`);
    assert.ok(partials > 0);
  });
}

void test("killed mid-tool: the tool never runs twice, and the model is told", async () => {
  await repeat("tool", async (name) => {
    await run(name, { prompt: "save: x", kill: { on: "tool", afterMs: random(120) } });
    const state = await run(name, {});
    assert.equal(state?.status, "idle");
    assert.equal(toolRuns(name), 1);
    assert.match(state.messages.find(({ role }) => role === "tool")?.text ?? "", /interrupted/i);
  });
});

void test("killed while waiting for approval: keeps waiting, runs once, and keeps who acted", async () => {
  await repeat("approval", async (name) => {
    const env = { APPROVAL: "wait" };
    const kill = () => ({ on: "waiting", afterMs: random(100) });
    await run(name, { prompt: "save: x", env, kill: kill() });
    await run(name, { env, kill: kill() });
    await run(name, { env, kill: kill() });
    assert.equal(toolRuns(name), 0);
    const state = await run(name, { env: { APPROVAL: "yes" } });
    assert.equal(state?.messages.at(-1)?.text, "Tool said: saved x");
    const [sent] = state.messages;
    assert.deepEqual(sent?.actor, { id: "u1", name: "Ann", kind: "human" });
    const result = state.messages.find(({ role }) => role === "tool");
    const actor = { id: "a1", name: "Reviewer", kind: "agent" };
    assert.deepEqual(result?.decision, { approved: true, reason: "", actor });
    assert.equal(toolRuns(name), 1);
  });
});

void test("killed at any moment around an approval: the tool runs at most once", async () => {
  await repeat("any", async (name) => {
    const env = { APPROVAL: "yes" };
    await run(name, { prompt: "save: x", env, kill: { on: "running", afterMs: random(400) } });
    const state = await run(name, { env, kill: { on: "running", afterMs: random(400) } });
    const final = state ?? (await run(name, { env }));
    assert.equal(final?.status, "idle");
    assert.ok(toolRuns(name) <= 1);
  });
});
