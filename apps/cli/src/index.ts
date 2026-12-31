import {
  type AgentOptions,
  anthropicProvider,
  askHumanTool,
  createModels,
  forLoop,
  type LoopOptions,
  type LoopResult,
  multiAgentLoop,
  parallelLoop,
  plannerLoop,
  toolLoop,
  untilLoop,
  withApproval,
} from "@super-harness/ai-core";

import { runAgent } from "./agent.ts";
import { approve, ask, review } from "./human.ts";
import { readFileTool, writeFileTool } from "./tools.ts";

const USAGE = `Usage: pnpm cli <loop> <prompt...>

  tool <prompt>          use tools until done
  for <prompt...>        one run per prompt, in order
  parallel <prompt...>   one run per prompt, at the same time
  until <prompt>         redo until you accept the result
  plan <goal>            plan, let you review the plan, then run it
  team <prompt>          a lead delegates to a researcher and a writer

Needs ANTHROPIC_API_KEY. Set MODEL to change the model.

  agent [prompt]         like tool, but saved: run it again to continue after a stop or a crash

Needs CLOUDFLARE_API_KEY and CLOUDFLARE_ACCOUNT_ID, or MODEL=fake to try it without an account.
Set MODEL to another Workers AI model, and SESSION to another file than .super-harness/session.sqlite.`;

function createAgent(): AgentOptions {
  const models = createModels();
  models.setProvider(anthropicProvider());
  const id = process.env["MODEL"] ?? "claude-opus-5-6";
  const model = models.getModel("anthropic", id);
  if (!model) throw new Error(`Unknown Anthropic model "${id}". Check MODEL.`);
  const agent: AgentOptions = {
    initialState: {
      model,
      systemPrompt: "You are a concise assistant working in the user's current directory.",
      tools: [readFileTool, writeFileTool, askHumanTool(ask)],
    },
    streamFn: models.streamSimple.bind(models),
  };
  return withApproval(agent, { approve, needsApproval: (name) => name === "write_file" });
}

async function runTeam(agent: AgentOptions, prompt: string, options: LoopOptions) {
  const withTools = (tools: NonNullable<AgentOptions["initialState"]>["tools"] = []) => ({
    ...agent,
    initialState: { ...agent.initialState, tools },
  });
  const team = {
    researcher: { description: "Reads files and reports facts", agent: withTools([readFileTool]) },
    writer: { description: "Writes files", agent: withTools([readFileTool, writeFileTool]) },
  };
  return multiAgentLoop(withTools([askHumanTool(ask)]), team, prompt, options);
}

type Command = (
  agent: AgentOptions,
  prompts: string[],
  options: LoopOptions,
) => Promise<LoopResult | LoopResult[]>;

const COMMANDS = new Map<string, Command>([
  ["tool", async (agent, prompts, options) => toolLoop(agent, prompts.join(" "), options)],
  ["for", async (agent, prompts, options) => forLoop(agent, prompts, (p) => p, options)],
  ["parallel", async (agent, prompts, options) => parallelLoop(agent, prompts, (p) => p, options)],
  [
    "until",
    async (agent, prompts, options) =>
      untilLoop(agent, prompts.join(" "), {
        ...options,
        check: async ({ text }) => review(text, options.signal),
      }),
  ],
  [
    "plan",
    async (agent, prompts, options) =>
      plannerLoop(agent, prompts.join(" "), {
        ...options,
        reviewPlan: async (steps) =>
          review(steps.map((step, i) => `${String(i + 1)}. ${step}`).join("\n"), options.signal),
      }),
  ],
  ["team", async (agent, prompts, options) => runTeam(agent, prompts.join(" "), options)],
]);

async function main(): Promise<void> {
  const [name = "", ...prompts] = process.argv.slice(2);
  if (name === "agent") {
    await runAgent(prompts.join(" "));
    return;
  }
  const command = COMMANDS.get(name);
  if (!command || prompts.length === 0) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const interrupt = new AbortController();
  process.once("SIGINT", () => {
    interrupt.abort(new Error("Interrupted"));
  });
  const results = await command(createAgent(), prompts, {
    signal: interrupt.signal,
    onEvent: (event, source) => {
      if (event.type === "tool_execution_start") console.error(`[${source}] ${event.toolName}`);
    },
  });
  for (const { status, text } of [results].flat()) {
    console.log(text);
    if (status === "limit") {
      console.error("Stopped at a limit; the result may be incomplete.");
      process.exitCode = 2;
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
