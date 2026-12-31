import type { Agent, AgentEvent, AgentMessage, FinishTurn } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";

const DEFAULT_MAX_TURNS = 50;

export interface LoopOptions {
  /** Model calls allowed per agent run. Default 50. */
  maxTurns?: number;
  signal?: AbortSignal;
  /** `source` names the run an event came from: "main", "item:0", "planner", "step:0" or a teammate. */
  onEvent?: (event: AgentEvent, source: string) => void | Promise<void>;
}

export interface LoopResult {
  /** "limit": stopped by a turn, iteration or output-token limit, so the work may be incomplete. */
  status: "done" | "limit";
  /** Text of the last assistant message. */
  text: string;
  messages: AgentMessage[];
}

/** `true` accepts. A string rejects, and is given to the model as the reason. */
export type Verdict = true | string;

export function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }
}

/** Ends the run after `maxTurns` model calls, but only if it would have gone on. */
function limitTurns(agent: Agent, maxTurns: number) {
  const original = agent.finishTurn;
  let turns = 0;
  let batchTerminated = true;
  let hit = false;

  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_start") batchTerminated = true;
    if (event.type === "tool_execution_end") {
      const { terminate } = event.result as { terminate?: boolean };
      batchTerminated &&= terminate === true;
    }
  });

  const finishTurn: FinishTurn = async (turn, signal) => {
    const decision = (await original?.(turn, signal)) ?? undefined;
    turns += 1;
    const goesOn =
      decision?.action === "continue" || (turn.toolResults.length > 0 && !batchTerminated);
    if (turns < maxTurns || !goesOn || decision?.action === "end") return decision;
    hit = true;
    return { action: "end" };
  };
  agent.finishTurn = finishTurn;

  return {
    wasHit: () => hit,
    restore: () => {
      unsubscribe();
      if (original) agent.finishTurn = original;
      else delete agent.finishTurn;
    },
  };
}

function toResult(agent: Agent, source: string, hitTurnLimit: boolean): LoopResult {
  const { messages, errorMessage } = agent.state;
  const last = messages.findLast((message) => message.role === "assistant");
  // Pi records model failures in its state instead of rejecting.
  if (!last || last.stopReason === "error" || last.stopReason === "aborted") {
    throw new Error(`Agent run "${source}" failed: ${errorMessage ?? "no assistant response"}`);
  }
  return {
    status: hitTurnLimit || last.stopReason === "length" ? "limit" : "done",
    text: contentText(last.content.filter((block) => block.type === "text")),
    messages: messages.slice(),
  };
}

/** Prompts an agent once and lets it use tools until it stops. Every loop is built on this. */
export async function runAgent(
  agent: Agent,
  prompt: string,
  source: string,
  options: LoopOptions,
): Promise<LoopResult> {
  const { maxTurns = DEFAULT_MAX_TURNS, signal, onEvent } = options;
  assertPositiveInteger("maxTurns", maxTurns);
  signal?.throwIfAborted();

  const limit = limitTurns(agent, maxTurns);
  const unsubscribe = agent.subscribe((event) => onEvent?.(event, source));
  const abort = () => {
    agent.abort();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await agent.prompt(prompt);
  } finally {
    signal?.removeEventListener("abort", abort);
    unsubscribe();
    limit.restore();
  }
  signal?.throwIfAborted();
  return toResult(agent, source, limit.wasHit());
}
