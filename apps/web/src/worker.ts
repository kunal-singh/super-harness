import type { ConversationObject } from "./conversation.ts";

export { ConversationObject } from "./conversation.ts";

export interface Env {
  CONVERSATION: DurableObjectNamespace<ConversationObject>;
  /** "fake", or a Workers AI model such as "@cf/zai-org/glm-4.7-flash". */
  MODEL: string;
  /** Absent with the fake model. */
  AI?: Ai;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, id] = /^\/conversations\/([\w-]{1,64})$/.exec(url.pathname) ?? [];
    if (!id) return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    // Browsers let any site open a socket here, so refuse the ones that are not this page.
    if (request.headers.get("Origin") !== url.origin) {
      return new Response("Wrong origin", { status: 403 });
    }
    // LOCAL ONLY: there is no login. Before deploying, check here who the user is and that the
    // conversation is theirs. Without that, anyone with the ID can read it and approve its tools.
    return env.CONVERSATION.getByName(id).fetch(request);
  },
} satisfies ExportedHandler<Env>;
