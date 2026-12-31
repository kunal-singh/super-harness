import { Agent, type AgentOptions, type AgentTool } from "@earendil-works/pi-agent-core";
import { obj, oneOf, str } from "@earendil-works/pi-schema";

import { type LoopOptions, type LoopResult, runAgent } from "./run.ts";

export interface Teammate {
  /** Tells the lead what to use this teammate for. */
  description: string;
  agent: AgentOptions;
}

function delegateTool(team: Record<string, Teammate>, options: LoopOptions) {
  const parameters = obj({
    teammate: oneOf(Object.keys(team)),
    task: str({
      minLength: 1,
      description: "Everything the teammate needs to know. It cannot see this conversation.",
    }),
  });
  const roster = Object.entries(team).map(([name, { description }]) => `- ${name}: ${description}`);
  const tool: AgentTool<typeof parameters> = {
    name: "delegate",
    label: "Delegate",
    description: `Give a task to a teammate and get its answer back. Teammates:\n${roster.join("\n")}`,
    parameters,
    execute: async (_id, { teammate, task }, signal) => {
      const member = team[teammate];
      if (!member) throw new Error(`Unknown teammate "${teammate}"`);
      const { signal: loopSignal, ...rest } = options;
      const runSignal = signal ?? loopSignal;
      const result = await runAgent(new Agent(member.agent), task, teammate, {
        ...rest,
        ...(runSignal && { signal: runSignal }),
      });
      const note = result.status === "limit" ? "[Stopped at a limit; may be incomplete]\n" : "";
      return { content: [{ type: "text", text: note + result.text }], details: result };
    },
  };
  return tool;
}

/**
 * A lead agent hands tasks to named teammates, in parallel when it asks for several at once.
 * A teammate's failure goes to the lead as a tool error; only the lead's own failure rejects.
 */
export async function multiAgentLoop(
  lead: AgentOptions,
  team: Record<string, Teammate>,
  prompt: string,
  options: LoopOptions = {},
): Promise<LoopResult> {
  if (Object.keys(team).length === 0) throw new Error("multiAgentLoop needs at least one teammate");
  const tools = [...(lead.initialState?.tools ?? []), delegateTool(team, options)];
  const agent = new Agent({ ...lead, initialState: { ...lead.initialState, tools } });
  return runAgent(agent, prompt, "main", options);
}
