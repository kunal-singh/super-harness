# super-harness

Agent loops built on [Pi](https://github.com/earendil-works/pi), and apps that use them.

- `packages/ai-core`: the harness, `@super-harness/ai-core`
- `apps/cli`: runs each loop from the terminal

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
