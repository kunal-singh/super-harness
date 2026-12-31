import { Agent, type AgentOptions, type AgentTool } from "@earendil-works/pi-agent-core";
import { arr, obj, str } from "@earendil-works/pi-schema";

import { repeatUntil } from "./loops.ts";
import {
  assertPositiveInteger,
  type LoopOptions,
  type LoopResult,
  runAgent,
  type Verdict,
} from "./run.ts";

export interface PlannerOptions extends LoopOptions {
  /** Default 10. */
  maxSteps?: number;
  /** Runs before any step does. A rejection's reason goes back to the planner. */
  reviewPlan?: (steps: string[]) => Verdict | Promise<Verdict>;
  /** Plans the planner may submit before giving up. Default 5. */
  maxPlans?: number;
}

export interface PlannerResult extends LoopResult {
  /** On "limit", this may be a plan that was never accepted. */
  plan: string[];
}

function submitPlanTool(maxSteps: number, onPlan: (steps: string[]) => void) {
  const parameters = obj({
    steps: arr(str({ minLength: 1 }), { minItems: 1, maxItems: maxSteps }),
  });
  const tool: AgentTool<typeof parameters> = {
    name: "submit_plan",
    label: "Submit plan",
    description: "Submit the ordered steps of the plan.",
    parameters,
    execute: async (_id, { steps }) => {
      onPlan(steps);
      return Promise.resolve({
        content: [{ type: "text", text: "Plan submitted." }],
        details: undefined,
        terminate: true,
      });
    },
  };
  return tool;
}

/** The caller's agent with only `submit_plan`: planning can have no side effects to approve. */
function plannerAgent(agent: AgentOptions, submitPlan: AgentTool): Agent {
  const options: AgentOptions = {
    ...agent,
    initialState: { ...agent.initialState, tools: [submitPlan] },
  };
  delete options.beforeToolCall;
  delete options.afterToolCall;
  return new Agent(options);
}

function planPrompt(agent: AgentOptions, goal: string, maxSteps: number): string {
  const tools = (agent.initialState?.tools ?? []).map((t) => `- ${t.name}: ${t.description}`);
  return [
    `Plan how to reach the goal below in at most ${String(maxSteps)} steps, then call submit_plan.`,
    "Do not carry out the plan. Another agent will run the steps in order.",
    `Tools that agent has:\n${tools.join("\n") || "none"}`,
    `Goal:\n${goal}`,
  ].join("\n\n");
}

function stepPrompt(goal: string, plan: string[], index: number): string {
  const step = `Carry out step ${String(index + 1)} of ${String(plan.length)}: ${plan[index] ?? ""}`;
  const intro =
    index === 0
      ? `Goal:\n${goal}\n\nPlan:\n${plan.map((s, i) => `${String(i + 1)}. ${s}`).join("\n")}\n\n`
      : "";
  const outro =
    index === plan.length - 1
      ? "\n\nThis is the last step. Finish with the complete answer to the goal."
      : "\n\nDo only this step.";
  return intro + step + outro;
}

/** Plans first, optionally has the plan reviewed, then runs the steps in one shared context. */
export async function plannerLoop(
  agent: AgentOptions,
  goal: string,
  options: PlannerOptions = {},
): Promise<PlannerResult> {
  const { maxSteps = 10, reviewPlan, maxPlans = 5, ...runOptions } = options;
  assertPositiveInteger("maxSteps", maxSteps);

  let plan: string[] = [];
  let submitted = false;
  const submitPlan = submitPlanTool(maxSteps, (steps) => {
    plan = steps;
    submitted = true;
  });
  const planning = await repeatUntil(
    plannerAgent(agent, submitPlan),
    planPrompt(agent, goal, maxSteps),
    "planner",
    {
      ...runOptions,
      maxIterations: maxPlans,
      check: async () => {
        if (!submitted) return "No plan was submitted. Call submit_plan with the steps.";
        submitted = false;
        const verdict = (await reviewPlan?.(plan)) ?? true;
        return verdict === true || `Plan rejected: ${verdict}\n\nCall submit_plan with a new one.`;
      },
    },
  );
  if (planning.status === "limit") return { ...planning, plan };

  const executor = new Agent(agent);
  let result = planning;
  for (const index of plan.keys()) {
    const prompt = stepPrompt(goal, plan, index);
    result = await runAgent(executor, prompt, `step:${String(index)}`, runOptions);
    if (result.status === "limit") break;
  }
  return { ...result, plan };
}
