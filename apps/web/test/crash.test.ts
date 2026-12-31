import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AgentState } from "@super-harness/ai-core/durable";

// Each kill interrupts several conversations. Raise CRASH_RUNS for more kills.
const RUNS = Number(process.env["CRASH_RUNS"] ?? 1);
const CONVERSATIONS = 10;
const storage = mkdtempSync(join(tmpdir(), "super-harness-web-"));
let port = 0;
let server: ChildProcess;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  assert.ok(address && typeof address === "object");
  return address.port;
}

async function start(): Promise<void> {
  const args = ["exec", "wrangler", "dev", "--env", "", "--ip", "127.0.0.1"];
  args.push("--port", String(port), "--inspector-port", "0", "--persist-to", storage);
  // Its own process group, so a kill also takes workerd, which runs the Durable Object.
  server = spawn("pnpm", args, {
    cwd: join(import.meta.dirname, ".."),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  server.stdout?.on("data", (chunk) => (output += String(chunk)));
  server.stderr?.on("data", (chunk) => (output += String(chunk)));
  for (let tries = 0; tries < 300; tries++) {
    if (server.exitCode !== null) break;
    if (
      await fetch(`http://127.0.0.1:${String(port)}/`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await sleep(100);
  }
  throw new Error(`wrangler dev did not start:\n${output}`);
}

async function kill(): Promise<void> {
  assert.ok(server.pid);
  const closed = new Promise((resolve) => server.once("close", resolve));
  process.kill(-server.pid, "SIGKILL");
  await closed;
}

before(async () => {
  port = await freePort();
  await start();
});
after(async () => {
  await kill();
  rmSync(storage, { recursive: true });
});

type Chat = Awaited<ReturnType<typeof open>>;

/** Opens a conversation as the page does. */
async function open(
  id: string,
  { name = "Ann", origin = `http://127.0.0.1:${String(port)}` } = {},
) {
  const url = `ws://127.0.0.1:${String(port)}/conversations/${id}?name=${name}`;
  const socket = new WebSocket(url, {
    headers: { Origin: origin },
  } as unknown as string[]);
  const states: AgentState[] = [];
  socket.addEventListener("message", ({ data }) => {
    states.push(JSON.parse(String(data)) as AgentState);
  });
  socket.addEventListener("error", () => undefined);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve);
    socket.addEventListener("close", () => {
      reject(new Error(`Could not open conversation ${id}`));
    });
  });
  return {
    act: (action: unknown) => {
      socket.send(JSON.stringify(action));
    },
    close: () => {
      socket.close();
    },
    /** Waits for the newest state to match. The heartbeat that resumes work takes up to 30 s. */
    until: async (matches: (state: AgentState) => boolean): Promise<AgentState> => {
      for (let tries = 0; tries < 900; tries++) {
        const newest = states.at(-1);
        if (newest && matches(newest)) return newest;
        await sleep(50);
      }
      throw new Error(`${id} stayed at ${JSON.stringify(states.at(-1))}`);
    },
  };
}

const isWaiting = ({ status }: AgentState) => status === "waiting";
const isIdle = ({ status, messages }: AgentState) => status === "idle" && messages.length > 0;

const lastText = ({ messages }: AgentState) => messages.at(-1)?.text ?? "";

/** Runs `before` in several conversations, kills the server, then runs `after` in each. */
async function crash(
  name: string,
  before: (chat: Chat) => Promise<void>,
  after: (chat: Chat) => Promise<void>,
): Promise<void> {
  for (let run = 0; run < RUNS; run++) {
    const ids = Array.from(
      { length: CONVERSATIONS },
      (_, i) => `${name}-${String(run)}-${String(i)}`,
    );
    await Promise.all(ids.map(async (id) => before(await open(id))));
    await kill();
    await start();
    await Promise.all(
      ids.map(async (id) => {
        const chat = await open(id);
        await after(chat);
        chat.close();
      }),
    );
  }
}

async function approve(chat: Chat): Promise<void> {
  const { approvals } = await chat.until(isWaiting);
  chat.act({ type: "decide", taskId: approvals[0]?.taskId, approved: true });
}

void test("killed mid-answer: resumes and stays readable", async () => {
  await crash(
    "answer",
    async (chat) => {
      // Spread the conversations out, so the kill finds each at another point of its answer.
      await sleep(Math.random() * 2500);
      chat.act({ type: "start", text: "hello" });
      await chat.until(({ partial }) => partial !== "");
    },
    async (chat) => {
      assert.match(lastText(await chat.until(isIdle)), /^Sentence 1\. .* Sentence 60\.$/);
    },
  );
});

void test("killed while waiting for approval: keeps waiting, then runs once", async () => {
  await crash(
    "waiting",
    async (chat) => {
      chat.act({ type: "start", text: "save: x" });
      await chat.until(isWaiting);
    },
    async (chat) => {
      await approve(chat);
      assert.equal(lastText(await chat.until(isIdle)), "Tool said: saved x, 1 in total");
    },
  );
});

void test("killed right after an approval: the tool runs at most once", async () => {
  await crash(
    "approved",
    async (chat) => {
      chat.act({ type: "start", text: "save: x" });
      await approve(chat);
      await sleep(Math.random() * 50);
    },
    async (chat) => {
      // The kill may have come before the approval was stored. Then it is asked again.
      if (isWaiting(await chat.until((state) => isIdle(state) || isWaiting(state)))) {
        await approve(chat);
        await chat.until(isIdle);
      }
      chat.act({ type: "start", text: "save: y" });
      await approve(chat);
      const answer = lastText(
        await chat.until((s) => isIdle(s) && lastText(s).includes("saved y")),
      );
      assert.match(answer, /saved y, [12] in total$/);
    },
  );
});

void test("records who acted, across a kill, and ignores a claimed actor", async () => {
  const ann = await open("actors");
  const forged = { id: "x", name: "Mallory", kind: "agent" };
  ann.act({ type: "start", text: "save: x", actor: forged });
  await ann.until(isWaiting);
  await kill();
  await start();
  const bob = await open("actors", { name: "Bob" });
  const { approvals } = await bob.until(isWaiting);
  bob.act({ type: "decide", taskId: approvals[0]?.taskId, approved: true, actor: forged });
  const { messages } = await bob.until(isIdle);
  const actor = (name: string) => ({ id: `unverified:${name}`, name, kind: "human" });
  assert.deepEqual(messages[0]?.actor, actor("Ann"));
  const result = messages.find(({ role }) => role === "tool");
  assert.deepEqual(result?.decision, { approved: true, reason: "", actor: actor("Bob") });
  bob.close();
});

void test("reject and stop", async () => {
  const chat = await open("stop");
  chat.act({ type: "start", text: "save: x" });
  const { approvals } = await chat.until(isWaiting);
  chat.act({ type: "decide", taskId: approvals[0]?.taskId, approved: false, reason: "not now" });
  const rejected = await chat.until(isIdle);
  assert.match(rejected.messages.at(-1)?.text ?? "", /rejected this call: not now/);
  chat.act({ type: "start", text: "hello" });
  await chat.until(({ partial }) => partial !== "");
  chat.act({ type: "stop" });
  await chat.until(({ status }) => status === "stopped");
  chat.close();
});

void test("another site cannot open a conversation", async () => {
  await assert.rejects(open("private", { origin: "https://example.com" }), /Could not open/);
});
