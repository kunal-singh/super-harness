import type { AgentOptions, AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";

import type { Verdict } from "./run.ts";

export interface ApprovalRequest {
  toolName: string;
  args: unknown;
  /** Aborted when the run is. Stop waiting for the human when it fires. */
  signal?: AbortSignal;
}

export interface ApprovalOptions {
  /** If this throws, the tool does not run. */
  approve: (request: ApprovalRequest) => Verdict | Promise<Verdict>;
  /** Which calls need a human. Default: all of them. */
  needsApproval?: (toolName: string, args: unknown) => boolean;
}

/** Returns agent options whose tool calls wait for a human. Works with every loop. */
export function withApproval(agent: AgentOptions, options: ApprovalOptions): AgentOptions {
  const { approve, needsApproval = () => true } = options;
  return {
    ...agent,
    beforeToolCall: async (context, signal) => {
      const earlier = await agent.beforeToolCall?.(context, signal);
      const toolName = context.toolCall.name;
      if (earlier?.block || !needsApproval(toolName, context.args)) return earlier;
      const verdict = await approve({ toolName, args: context.args, ...(signal && { signal }) });
      if (verdict === true) return earlier;
      return { block: true, reason: `A human rejected this call: ${verdict || "no reason given"}` };
    },
  };
}

const askHumanParameters = obj({ question: str({ minLength: 1 }) });

/** A tool the model calls when it needs an answer only a human has. */
export function askHumanTool(
  ask: (question: string, signal?: AbortSignal) => Promise<string>,
): AgentTool<typeof askHumanParameters> {
  return {
    name: "ask_human",
    label: "Ask human",
    description:
      "Ask the user a question and wait for the answer. Use it when you are blocked on a decision " +
      "or a fact that only the user has.",
    parameters: askHumanParameters,
    executionMode: "sequential",
    execute: async (_id, { question }, signal) => ({
      content: [{ type: "text", text: await ask(question, signal) }],
      details: undefined,
    }),
  };
}
