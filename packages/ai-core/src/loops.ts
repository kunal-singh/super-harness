import { Agent, type AgentOptions } from "@earendil-works/pi-agent-core";

import {
  assertPositiveInteger,
  type LoopOptions,
  type LoopResult,
  runAgent,
  type Verdict,
} from "./run.ts";

/** Model calls tools and reads their results until it has nothing left to call. */
export async function toolLoop(
  agent: AgentOptions,
  prompt: string,
  options: LoopOptions = {},
): Promise<LoopResult> {
  return runAgent(new Agent(agent), prompt, "main", options);
}

export interface ForOptions extends LoopOptions {
  /** Called as each item finishes, so completed work survives a later item failing. */
  onResult?: (result: LoopResult, index: number) => void | Promise<void>;
}

export interface ParallelOptions extends ForOptions {
  /** Items in flight at once. Default 4. */
  concurrency?: number;
}

/** One run per item, several at a time, each with fresh context. The first failure stops the rest. */
export async function parallelLoop<T>(
  agent: AgentOptions,
  items: readonly T[],
  toPrompt: (item: T, index: number) => string,
  options: ParallelOptions = {},
): Promise<LoopResult[]> {
  const { concurrency = 4, onResult, ...runOptions } = options;
  assertPositiveInteger("concurrency", concurrency);
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;

  const results: LoopResult[] = [];
  const queue = items.entries();
  const work = async () => {
    for (const [index, item] of queue) {
      const prompt = toPrompt(item, index);
      const result = await runAgent(new Agent(agent), prompt, `item:${String(index)}`, {
        ...runOptions,
        signal,
      });
      results[index] = result;
      await onResult?.(result, index);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, work);
  try {
    await Promise.all(workers);
  } catch (error) {
    stop.abort(error);
    await Promise.allSettled(workers);
    throw error;
  }
  return results;
}

/** One run per item, in order, each with fresh context. */
export async function forLoop<T>(
  agent: AgentOptions,
  items: readonly T[],
  toPrompt: (item: T, index: number) => string,
  options: ForOptions = {},
): Promise<LoopResult[]> {
  return parallelLoop(agent, items, toPrompt, { ...options, concurrency: 1 });
}

export interface UntilOptions extends LoopOptions {
  /** A rejection's reason becomes the next prompt. */
  check: (result: LoopResult) => Verdict | Promise<Verdict>;
  /** Default 5. */
  maxIterations?: number;
}

/** Reruns one agent in the same context until `check` accepts. */
export async function repeatUntil(
  agent: Agent,
  prompt: string,
  source: string,
  options: UntilOptions,
): Promise<LoopResult> {
  const { check, maxIterations = 5, ...runOptions } = options;
  assertPositiveInteger("maxIterations", maxIterations);
  let nextPrompt = prompt;
  for (let iteration = 1; ; iteration += 1) {
    const result = await runAgent(agent, nextPrompt, source, runOptions);
    const verdict = await check(result);
    if (verdict === true) return { ...result, status: "done" };
    if (iteration >= maxIterations) return { ...result, status: "limit" };
    nextPrompt = verdict;
  }
}

/** Works in one context until `check` accepts the result, feeding each rejection back in. */
export async function untilLoop(
  agent: AgentOptions,
  prompt: string,
  options: UntilOptions,
): Promise<LoopResult> {
  return repeatUntil(new Agent(agent), prompt, "main", options);
}
