import { createInterface } from "node:readline/promises";

import type { ApprovalRequest, Verdict } from "@super-harness/ai-core";

// Parallel agents can need the human at the same moment, but there is one terminal.
let previous: Promise<unknown> = Promise.resolve();

async function readAnswer(question: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!process.stdin.isTTY) throw new Error("A human is needed, but stdin is not a terminal");
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const closed = new AbortController();
  terminal.once("close", () => {
    closed.abort(new Error("Input closed without an answer"));
  });
  // The prompt takes Ctrl-C for itself. Pass it on so it stops the whole run.
  terminal.once("SIGINT", () => {
    process.kill(process.pid, "SIGINT");
  });
  try {
    const signals = signal ? [signal, closed.signal] : [closed.signal];
    const answer = await terminal.question(`\n${question}\n> `, {
      signal: AbortSignal.any(signals),
    });
    return answer.trim();
  } finally {
    terminal.close();
  }
}

export async function ask(question: string, signal?: AbortSignal): Promise<string> {
  const answer = previous.then(async () => readAnswer(question, signal));
  previous = answer.catch(() => undefined);
  return answer;
}

/** Only an explicit "y" accepts. Anything else is the reason for rejecting. */
export async function review(subject: string, signal?: AbortSignal): Promise<Verdict> {
  const answer = await ask(`${subject}\n\nType y to accept, or say what to change.`, signal);
  return answer.toLowerCase() === "y" || answer || "Rejected without a reason.";
}

export async function approve({ toolName, args, signal }: ApprovalRequest): Promise<Verdict> {
  return review(`Allow ${toolName}?\n${JSON.stringify(args, null, 2)}`, signal);
}
