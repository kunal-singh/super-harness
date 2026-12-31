import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import {
  type Conversation,
  type ConversationWatch,
  Harness,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AgentTool } from "@super-harness/ai-core";
import {
  type Actor,
  agentState,
  createAgentRegistry,
  decision,
  DEFAULT_MAX_TURNS,
  userMessage,
} from "@super-harness/ai-core/durable";
import { createFakeModel } from "@super-harness/ai-core/fake-model";

import { approve } from "./human.ts";
import { readFileTool, writeFileTool } from "./tools.ts";

/** Whoever is at this terminal. */
const user: Actor = { id: "local", name: "Local user", kind: "human" };

function createModel() {
  const id = process.env["MODEL"] ?? "@cf/zai-org/glm-4.7-flash";
  if (id === "fake") {
    const args = (text: string) => ({ path: "fake-note.txt", content: text });
    return createFakeModel({ tool: "write_file", args });
  }
  if (!process.env["CLOUDFLARE_API_KEY"] || !process.env["CLOUDFLARE_ACCOUNT_ID"]) {
    throw new Error("Set CLOUDFLARE_API_KEY and CLOUDFLARE_ACCOUNT_ID, or MODEL=fake.");
  }
  const models = createModels();
  models.setProvider(cloudflareWorkersAIProvider());
  const model = models.getModel("cloudflare-workers-ai", id);
  if (!model) throw new Error(`Unknown Workers AI model "${id}". Check MODEL.`);
  return { models, model };
}

function durable(tool: AgentTool, replay: "safe" | "unsafe"): ToolRegistration {
  const { name, description, parameters, execute } = tool;
  return {
    name,
    description,
    parameters,
    replay,
    execute: async (args, api, { abortSignal }) => ({
      output: (await execute(api.callId, args, abortSignal)).content,
    }),
  };
}

/** Pi allows one process per file but does not check. The system drops this lock on any exit. */
function lock(file: string): DatabaseSync {
  const database = new DatabaseSync(`${file}.lock`);
  try {
    database.exec("BEGIN EXCLUSIVE");
  } catch (cause) {
    const message = `Another process is using ${file}. Set SESSION to use another file.`;
    throw new Error(message, { cause });
  }
  return database;
}

/** Shows progress and asks for approvals until the conversation is idle. */
async function follow(
  harness: Harness,
  conversation: Conversation,
  watch: ConversationWatch,
  signal: AbortSignal,
): Promise<void> {
  const asked = new Set<number>();
  let shown = agentState(watch.value).messages.length;
  const failure = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      reject(signal.reason as Error);
    });
    const update = () => {
      const { messages, approvals } = agentState(watch.value);
      for (const { role, text } of messages.slice(shown)) {
        if (role === "tool") console.error(`[${text.split("\n", 1)[0] ?? ""}]`);
      }
      shown = messages.length;
      for (const { taskId, toolName, args } of approvals) {
        if (asked.has(taskId)) continue;
        asked.add(taskId);
        approve({ toolName, args, signal })
          .then(async (verdict) => harness.signal(taskId, ...decision(verdict, user), context))
          .catch(reject);
      }
    };
    update();
    watch.start(() => {
      update();
      return Promise.resolve();
    });
  });
  await Promise.race([conversation.waitForIdle(context), failure]);
}

/** Runs the prompt, or continues what the last run left unfinished. */
export async function runAgent(prompt: string): Promise<void> {
  const { models, model } = createModel();
  const file = process.env["SESSION"] ?? ".super-harness/session.sqlite";
  mkdirSync(dirname(file), { recursive: true });
  const held = lock(file);
  const registry = createAgentRegistry({
    instructions: "You are a concise assistant working in the user's current directory.",
    tools: [durable(readFileTool, "safe"), durable(writeFileTool, "unsafe")],
    needsApproval: (name) => name === "write_file",
  });
  const harness = await Harness.open(
    await openNodeSqliteStorage(file),
    { models, registry },
    context,
  );
  const interrupt = new AbortController();
  process.once("SIGINT", () => {
    interrupt.abort(new Error("Paused. Run `pnpm cli agent` to continue."));
  });
  try {
    const root = await harness.root(context, { agent: { maxTurns: DEFAULT_MAX_TURNS } });
    await root.configure({ model: { provider: model.provider, modelId: model.id } }, context);
    if (prompt) await root.submit({ type: "input", ...userMessage(prompt, user) }, context);
    else harness.resume();
    await follow(harness, root, await root.watch(context), interrupt.signal);
    const { status, messages, failure } = agentState((await root.watch(context)).value);
    if (failure) throw new Error(failure);
    console.log(messages.findLast(({ role }) => role === "assistant")?.text ?? "Nothing to do.");
    if (status === "incomplete") {
      console.error("Stopped at a limit; the result may be incomplete.");
      process.exitCode = 2;
    }
  } finally {
    await harness.close(context);
    held.close();
  }
}
