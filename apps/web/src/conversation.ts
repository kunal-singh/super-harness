import { DurableObject } from "cloudflare:workers";

import { createModels } from "@earendil-works/pi-ai/models";
import { type ConversationWatch, Harness, type TaskId } from "@earendil-works/pi-durable";
import {
  type Actor,
  agentState,
  createAgentRegistry,
  decision,
  DEFAULT_MAX_TURNS,
  userMessage,
} from "@super-harness/ai-core/durable";
import { createFakeModel } from "@super-harness/ai-core/fake-model";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { WebSockets } from "agents/websockets";
import { z } from "zod";

import { noteTools } from "./notes.ts";
import type { Env } from "./worker.ts";

/** What a browser may ask for. Who asks comes from its connection, never from the message. */
const Action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), text: z.string().trim().min(1).max(20_000) }),
  z.object({
    type: z.literal("decide"),
    taskId: z.number().int(),
    approved: z.boolean(),
    reason: z.string().max(2000).default(""),
  }),
  z.object({ type: z.literal("stop") }),
]);

function createModel({ MODEL, AI }: Env) {
  if (MODEL === "fake") return createFakeModel({ tool: "save_note" });
  if (!AI) throw new Error(`Model "${MODEL}" needs the AI binding. Check wrangler.jsonc.`);
  const ai = createAI({ binding: AI });
  const models = createModels();
  models.setProvider(ai.provider);
  const model = ai(MODEL as `@cf/${string}`);
  if (!models.getModel(model.provider, model.id)) {
    throw new Error(`Unknown Workers AI model "${MODEL}". Check wrangler.jsonc.`);
  }
  return { models, model };
}

/**
 * UNVERIFIED placeholder: the name the browser picked, so anyone can take any name. With a login,
 * use the signed-in user that worker.ts checked instead.
 */
function unverifiedActor(request: Request): Actor {
  const name = new URL(request.url).searchParams.get("name")?.trim().slice(0, 50) || "Guest";
  return { id: `unverified:${name}`, name, kind: "human" };
}

/** One conversation: its agent, its history and the browsers watching it. */
export class ConversationObject extends DurableObject<Env> {
  readonly #model = createModel(this.env);
  readonly #registry = createAgentRegistry({
    instructions: "You are a concise assistant that can keep notes for the user.",
    tools: noteTools(this.ctx.storage.sql),
    needsApproval: (name) => name === "save_note",
  });
  readonly #harness = new PiHarness({
    harness: async ({ storage, context, instrument }) =>
      Harness.open(
        storage,
        instrument({
          models: this.#model.models,
          registry: this.#registry,
          onReport: (report) => {
            console.warn("pi report", report);
          },
        }),
        context,
      ),
    defaults: { model: this.#model.model, maxTurns: DEFAULT_MAX_TURNS },
  });
  #watch: Promise<ConversationWatch> | undefined;

  readonly lifecycle = Lifecycle.install(this)
    .use(
      new WebSockets({
        // Only this app's own messages, not the Agents SDK's.
        protocol: false,
        handlers: {
          onConnect: async (socket, { request }) => {
            socket.setState(unverifiedActor(request));
            socket.send(await this.#state());
          },
          // Without a reply, the browser waits a long time before it reports the close.
          onClose: (socket, code) => {
            if (code !== 1006) socket.close();
          },
          onMessage: async (socket, message) => {
            try {
              const action = Action.parse(JSON.parse(String(message)));
              // Kept with the socket, so it is still there after the object restarts.
              await this.#act(action, socket.state as Actor);
            } catch (error) {
              const text = error instanceof Error ? error.message : String(error);
              socket.send(JSON.stringify({ error: text }));
            }
          },
        },
      }),
    )
    .use(this.#harness);

  /** Sockets outlive a restart of the object, but the watch that feeds them does not. */
  async onStart(): Promise<void> {
    if (this.ctx.getWebSockets().length > 0) this.#broadcast(await this.#state());
  }

  async #act(action: z.infer<typeof Action>, actor: Actor): Promise<void> {
    if (action.type === "start") {
      const { content, entry } = userMessage(action.text, actor);
      await this.#harness.submit(content, { entry });
    } else if (action.type === "stop") {
      await this.#harness.abort();
    } else {
      const verdict = action.approved || action.reason;
      await this.#harness.signal(action.taskId as TaskId, ...decision(verdict, actor));
    }
  }

  async #state(): Promise<string> {
    this.#watch ??= this.#startWatch();
    return JSON.stringify(agentState((await this.#watch).value));
  }

  async #startWatch(): Promise<ConversationWatch> {
    const watch = await this.#harness.session().watch();
    // ponytail: sends the whole state on every change. Send Pi's operations if chats get long.
    watch.start((call) => {
      if (call.kind === "value") this.#broadcast(JSON.stringify(agentState(call.value)));
      return Promise.resolve();
    });
    // Pi reopens after a storage error, which ends the watch.
    void watch.closed.then(async () => {
      this.#watch = undefined;
      if (this.ctx.getWebSockets().length > 0) this.#broadcast(await this.#state());
    });
    return watch;
  }

  #broadcast(state: string): void {
    for (const socket of this.ctx.getWebSockets()) socket.send(state);
  }
}
