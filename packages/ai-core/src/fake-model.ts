import {
  type AssistantMessage,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";

const STORY = Array.from({ length: 60 }, (_, i) => `Sentence ${String(i + 1)}.`).join(" ");

export interface FakeModelOptions {
  /** The tool "save" calls, and its arguments for the text after it. */
  tool: string;
  args?: (text: string) => Record<string, string>;
  tokensPerSecond?: number;
}

function reply(messages: readonly Message[], { tool, args }: FakeModelOptions): AssistantMessage {
  const last = messages.at(-1);
  if (last?.role === "toolResult") {
    const text = last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return fauxAssistantMessage(`Tool said: ${text}`);
  }
  const content = last?.role === "user" ? last.content : "";
  const sent = typeof content === "string" ? content : JSON.stringify(content);
  const prompt = sent.replace(/^\[From .*\]\n/, "");
  const [, command, text = ""] = /^(save|cut off|always cut off)\b:? ?(.*)/i.exec(prompt) ?? [];
  const retry = prompt.includes("Send it again");
  if (!command && !retry) return fauxAssistantMessage(STORY);
  const alwaysCut = messages.some((message) => JSON.stringify(message).includes("always cut off"));
  const whole = command === "save" || (retry && !alwaysCut);
  return fauxAssistantMessage(fauxToolCall(tool, args?.(text) ?? { text }), {
    stopReason: whole ? "toolUse" : "length",
  });
}

/**
 * A model that needs no account. It decides from the transcript alone, so it also works after a
 * restart: "save <text>" calls the tool, "cut off" sends a truncated call, anything else streams
 * text.
 */
export function createFakeModel(options: FakeModelOptions) {
  const faux = fauxProvider({ api: "faux", tokensPerSecond: options.tokensPerSecond ?? 60 });
  const next = (context: { messages: readonly Message[] }): AssistantMessage => {
    faux.appendResponses([next]);
    return reply(context.messages, options);
  };
  faux.setResponses([next]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, model: faux.getModel() };
}
