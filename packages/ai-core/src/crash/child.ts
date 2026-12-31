// Runs the durable agent in its own process, so crash.test.ts can kill it. Usage:
// node child.ts <sqlite file> <tool log> [prompt]
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineTool, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

import { agentState, createAgentRegistry, decision, userMessage } from "../durable.ts";
import { createFakeModel } from "../fake-model.ts";

const [file = "", log = "", prompt] = process.argv.slice(2);
const ann = { id: "u1", name: "Ann", kind: "human" } as const;
const reviewer = { id: "a1", name: "Reviewer", kind: "agent" } as const;
const say = (event: string) => process.stdout.write(`${event}\n`);

const save = defineTool({
  name: "save",
  description: "Save a note",
  parameters: obj({ text: str() }),
  execute: async ({ text }) => {
    appendFileSync(log, `${text}\n`);
    say("tool");
    await sleep(150);
    return { output: [{ type: "text", text: `saved ${text}` }] };
  },
});

const { models, model } = createFakeModel({ tool: "save", tokensPerSecond: 150 });
const registry = createAgentRegistry({
  instructions: "Test agent",
  tools: [save],
  needsApproval: () => process.env["APPROVAL"] !== undefined,
});
const harness = await Harness.open(
  await openNodeSqliteStorage(file),
  {
    models,
    registry,
    settings: {
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 10 },
      progress: { persistWithinMs: Number(process.env["PERSIST_MS"] ?? 1000) },
    },
  },
  context,
);
const root = await harness.root(context, {
  agent: { model: { provider: model.provider, modelId: model.id } },
});
const watch = await root.watch(context);
let told = "";
const report = () => {
  const { status, partial, approvals } = agentState(watch.value);
  const event = partial ? "streaming" : status;
  if (event !== told) say(event);
  told = event;
  const [approval] = approvals;
  if (approval && process.env["APPROVAL"] === "yes") {
    void harness.signal(approval.taskId, ...decision(true, reviewer), context);
  }
};
report();
watch.start(() => {
  report();
  return Promise.resolve();
});
if (prompt) await root.submit({ type: "input", ...userMessage(prompt, ann) }, context);
else harness.resume();
// A parked run holds nothing open, so stay alive to be killed.
if (process.env["APPROVAL"] === "wait") setInterval(() => undefined, 1000);
else {
  await root.waitForIdle(context);
  say(`end ${JSON.stringify(agentState((await root.watch(context)).value))}`);
  await harness.close(context);
}
