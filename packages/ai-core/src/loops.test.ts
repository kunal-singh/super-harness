import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentOptions, AgentTool } from "@earendil-works/pi-agent-core";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
  fauxToolCall,
} from "@earendil-works/pi-ai";

import {
  askHumanTool,
  forLoop,
  multiAgentLoop,
  obj,
  parallelLoop,
  plannerLoop,
  toolLoop,
  untilLoop,
  withApproval,
} from "./index.ts";

function fakeAgent(responses: FauxResponseStep[], tools: AgentTool[] = []) {
  const faux = fauxProvider();
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const agent: AgentOptions = {
    initialState: { model: faux.getModel(), tools },
    streamFn: models.streamSimple.bind(models),
  };
  return { agent, state: faux.state };
}

function pingTool() {
  const calls: string[] = [];
  const tool: AgentTool = {
    name: "ping",
    label: "Ping",
    description: "Ping",
    parameters: obj({}),
    execute: async (id) => {
      calls.push(id);
      return Promise.resolve({ content: [{ type: "text", text: "pong" }], details: undefined });
    },
  };
  return { tool, calls };
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" });
const seen = (value: unknown) => JSON.stringify(value);

void test("toolLoop runs tools until the model stops", async () => {
  const { tool, calls } = pingTool();
  const { agent } = fakeAgent([call("ping"), fauxAssistantMessage("finished")], [tool]);
  const result = await toolLoop(agent, "go");
  assert.equal(result.status, "done");
  assert.equal(result.text, "finished");
  assert.equal(calls.length, 1);
});

void test("toolLoop reports the turn limit, but not when the model stops on that turn", async () => {
  const { tool } = pingTool();
  const cut = fakeAgent([call("ping"), call("ping"), call("ping")], [tool]);
  assert.equal((await toolLoop(cut.agent, "go", { maxTurns: 2 })).status, "limit");
  assert.equal(cut.state.callCount, 2);
  const exact = fakeAgent([call("ping"), fauxAssistantMessage("ok")], [tool]);
  assert.equal((await toolLoop(exact.agent, "go", { maxTurns: 2 })).status, "done");
});

void test("toolLoop rejects on model failure, bad limits and abort", async () => {
  await assert.rejects(toolLoop(fakeAgent([failure()]).agent, "go"), /"main" failed: boom/);
  await assert.rejects(toolLoop(fakeAgent([]).agent, "go", { maxTurns: 0 }), RangeError);

  const controller = new AbortController();
  const { tool } = pingTool();
  const { agent, state } = fakeAgent([call("ping"), fauxAssistantMessage("late")], [tool]);
  const onEvent = ({ type }: { type: string }) => {
    if (type === "tool_execution_start") controller.abort(new Error("stopped by user"));
  };
  await assert.rejects(
    toolLoop(agent, "go", { signal: controller.signal, onEvent }),
    /stopped by user/,
  );
  assert.equal(state.callCount, 1);
});

void test("forLoop gives each item fresh context, in order", async () => {
  const echo: FauxResponseStep = (context) =>
    fauxAssistantMessage(String(context.messages.filter((m) => m.role === "user").length));
  const { agent } = fakeAgent([echo, echo, echo]);
  const order: number[] = [];
  const results = await forLoop(agent, ["a", "b", "c"], (item) => item, {
    onResult: (_result, index) => void order.push(index),
  });
  assert.deepEqual(order, [0, 1, 2]);
  assert.deepEqual(
    results.map((result) => result.text),
    ["1", "1", "1"],
  );
});

void test("parallelLoop caps concurrency and keeps item order", async () => {
  let active = 0;
  let peak = 0;
  const step: FauxResponseStep = async (context) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return fauxAssistantMessage(/n=\d/.exec(seen(context.messages))?.[0] ?? "");
  };
  const { agent } = fakeAgent([step, step, step, step, step]);
  const results = await parallelLoop(agent, [0, 1, 2, 3, 4], (n) => `n=${String(n)}`, {
    concurrency: 2,
  });
  assert.equal(peak, 2);
  assert.deepEqual(
    results.map((result) => result.text),
    ["n=0", "n=1", "n=2", "n=3", "n=4"],
  );
});

void test("parallelLoop stops taking items after a failure", async () => {
  const { agent, state } = fakeAgent([failure(), fauxAssistantMessage("ok")]);
  await assert.rejects(
    parallelLoop(agent, ["a", "b", "c", "d"], (item) => item, { concurrency: 2 }),
    /boom/,
  );
  assert.ok(state.callCount <= 2);
});

void test("untilLoop feeds rejections back and reports giving up", async () => {
  const second: FauxResponseStep = (context) =>
    fauxAssistantMessage(seen(context.messages).includes("too short") ? "longer" : "no feedback");
  const { agent } = fakeAgent([fauxAssistantMessage("x"), second]);
  const check = ({ text }: { text: string }) => text === "longer" || "too short";
  const result = await untilLoop(agent, "write", { check });
  assert.deepEqual([result.status, result.text], ["done", "longer"]);

  const stuck = fakeAgent([fauxAssistantMessage("x"), fauxAssistantMessage("x")]);
  const gaveUp = await untilLoop(stuck.agent, "write", { check, maxIterations: 2 });
  assert.equal(gaveUp.status, "limit");
});

void test("plannerLoop replans on rejection, then runs the accepted steps", async () => {
  const { agent } = fakeAgent([
    call("submit_plan", { steps: ["bad"] }),
    call("submit_plan", { steps: ["one", "two"] }),
    fauxAssistantMessage("did one"),
    fauxAssistantMessage("answer"),
  ]);
  const sources = new Set<string>();
  const result = await plannerLoop(agent, "goal", {
    reviewPlan: (steps) => steps.length === 2 || "needs two steps",
    onEvent: (_event, source) => void sources.add(source),
  });
  assert.deepEqual([result.status, result.text], ["done", "answer"]);
  assert.deepEqual(result.plan, ["one", "two"]);
  assert.deepEqual([...sources], ["planner", "step:0", "step:1"]);
});

void test("plannerLoop runs nothing when no plan is accepted", async () => {
  const { agent, state } = fakeAgent([call("submit_plan", { steps: ["a"] })]);
  const result = await plannerLoop(agent, "goal", { reviewPlan: () => "no", maxPlans: 1 });
  assert.equal(result.status, "limit");
  assert.equal(state.callCount, 1);
});

void test("multiAgentLoop returns teammate answers and failures to the lead", async () => {
  const last: FauxResponseStep = (context) => fauxAssistantMessage(seen(context.messages));
  const lead = fakeAgent([
    call("delegate", { teammate: "good", task: "t" }),
    call("delegate", { teammate: "broken", task: "t" }),
    last,
  ]);
  const team = {
    good: { description: "works", agent: fakeAgent([fauxAssistantMessage("fact 42")]).agent },
    broken: { description: "fails", agent: fakeAgent([failure()]).agent },
  };
  const result = await multiAgentLoop(lead.agent, team, "go");
  assert.match(result.text, /fact 42/);
  assert.match(result.text, /broken.* failed: boom/);
  await assert.rejects(multiAgentLoop(lead.agent, {}, "go"), /at least one teammate/);
});

void test("withApproval blocks rejected calls, and calls whose approval throws", async () => {
  const last: FauxResponseStep = (context) => fauxAssistantMessage(seen(context.messages));
  const run = async (approve: () => true | string, needsApproval?: () => boolean) => {
    const { tool, calls } = pingTool();
    const { agent } = fakeAgent([call("ping"), last], [tool]);
    const gated = withApproval(agent, { approve, ...(needsApproval && { needsApproval }) });
    const { text } = await toolLoop(gated, "go");
    return { text, ran: calls.length };
  };
  assert.equal((await run(() => true)).ran, 1);
  const rejected = await run(() => "not today");
  assert.equal(rejected.ran, 0);
  assert.match(rejected.text, /not today/);
  const threw = await run(() => {
    throw new Error("terminal closed");
  });
  assert.equal(threw.ran, 0);
  const skipped = await run(
    () => "no",
    () => false,
  );
  assert.equal(skipped.ran, 1);
});

void test("withApproval keeps an existing beforeToolCall block", async () => {
  const { tool, calls } = pingTool();
  const { agent } = fakeAgent([call("ping"), fauxAssistantMessage("ok")], [tool]);
  agent.beforeToolCall = async () => Promise.resolve({ block: true });
  await toolLoop(withApproval(agent, { approve: () => true }), "go");
  assert.equal(calls.length, 0);
});

void test("askHumanTool gives the human's answer to the model", async () => {
  const last: FauxResponseStep = (context) => fauxAssistantMessage(seen(context.messages));
  const ask = askHumanTool(async (question) => Promise.resolve(`${question} blue`));
  const { agent } = fakeAgent([call("ask_human", { question: "Color?" }), last], [ask]);
  assert.match((await toolLoop(agent, "go")).text, /Color\? blue/);
});
