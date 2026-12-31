# super-harness

Agent loops built on [Pi](https://github.com/earendil-works/pi), and apps that use them.

- `packages/ai-core`: the harness, `@super-harness/ai-core`
- `apps/cli`: runs each loop from the terminal
- `apps/web`: runs the durable agent on Cloudflare, one Durable Object per conversation. **Local only
  for now: it has no login**

## Loops

| Export           | What it does                                                 |
| ---------------- | ------------------------------------------------------------ |
| `toolLoop`       | Calls tools until the model is done                          |
| `forLoop`        | One run per item, in order, each with fresh context          |
| `parallelLoop`   | One run per item, several at a time, each with fresh context |
| `untilLoop`      | Repeats in one context until `check` accepts the result      |
| `plannerLoop`    | Plans, optionally has the plan reviewed, then runs the steps |
| `multiAgentLoop` | A lead agent delegates tasks to named teammates              |

Every loop takes Pi's `AgentOptions`, and accepts `maxTurns`, `signal` and `onEvent`. A model failure
rejects. A result with `status: "limit"` stopped early and may be incomplete.

## Human in the loop

| Export or option           | When the human is asked                    |
| -------------------------- | ------------------------------------------ |
| `withApproval(agent, …)`   | Before a tool call runs. Works in any loop |
| `askHumanTool(ask)`        | When the model has a question              |
| `plannerLoop` `reviewPlan` | Before any step of a plan runs             |
| `untilLoop` `check`        | After each result                          |

These callbacks return `true` to accept or a string saying what is wrong, except `ask`, which returns
the answer.

## Durable agent (prototype)

The loops above live in memory and end with their process. `@super-harness/ai-core/durable` runs the
tool loop on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) instead,
which saves every step. A run survives a crash and can wait for an approval without a process.

| Export                | What it does                                                          |
| --------------------- | --------------------------------------------------------------------- |
| `createAgentRegistry` | Instructions, tools and the approval step, ready for `Harness.open()` |
| `agentState`          | Turns Pi's view of a conversation into what an interface shows        |
| `userMessage`         | A message and who sent it, for `submit()`                             |
| `decision`            | The answer to an approval and who gave it, for `harness.signal()`     |

`userMessage` and `decision` take an actor: an id, a name, and whether it is a human or an agent. Both
are saved with the conversation, and the model sees who sent each message. The app must check who the
actor is; `ai-core` does not. In `apps/web` it is only a name the browser picked. Pi has no place to
save who stopped a run, so that is not recorded.

Apps bring their own storage and model. After a crash, only tools marked `replay: "safe"` run again.
For any other tool the model is told that the call was interrupted.

```sh
# Terminal. Run it without a prompt to continue after a stop or a crash.
MODEL=fake pnpm cli agent "save: hello"
CLOUDFLARE_API_KEY=... CLOUDFLARE_ACCOUNT_ID=... pnpm cli agent "Summarize README.md"

# Browser, at http://localhost:8787
pnpm web:fake
pnpm web
```

`pnpm web` uses Workers AI through your Cloudflare login, and usage counts against that account even
though the app runs locally. The fake model needs no account: "save: …" calls a tool that needs
approval, "cut off" sends a broken tool call, and anything else streams text. The model is `MODEL`, in
`apps/web/wrangler.jsonc` for the web app; a change there applies to new conversations.

`pnpm test` includes tests that kill the process mid-run. `CRASH_RUNS=100 pnpm test` kills it more
often.

All `@earendil-works/pi-*` and `chord` versions are pinned and must stay equal. Pi Durable is
experimental, and an older version may not read what a newer one stored.

## Use

Needs Node 22.19 or later and pnpm. Committing also needs
[gitleaks](https://github.com/gitleaks/gitleaks) (`brew install gitleaks`), which blocks commits that
contain secrets.

```sh
pnpm install
pnpm test
ANTHROPIC_API_KEY=... pnpm cli plan "Summarize README.md into SUMMARY.md"
```

To add an app, create `apps/<name>` and depend on `"@super-harness/ai-core": "workspace:*"`.
