# DEV Challenge Submission Draft — Sentry Agent Tracing Challenge

> **Tags:** `devchallenge`, `sentrychallenge`, `ai`, `observability`
> **Target Challenge:** https://dev.to/challenges/sentry-2026-12-02

---

## What I Built

**AEGIS-9** is an adversarial multi-agent SRE incident-response swarm and live "Agent Flight Recorder" built with Node.js, TypeScript, Express, OpenAI-compatible SDKs (supporting local **FreeLLMAPI** or OpenAI), and **Sentry AI Agent Monitoring** (`@sentry/node`).

Instead of guessing why an agent is slow, burning tokens, or looping on failing tools, AEGIS-9 runs the **exact same production outage** (`checkout-502`, `worker-oom`, `auth-skew`) in two modes:
- **Chaos Mode (Before):** Unpruned verbose prompts, ambiguous tool calls that trigger real `BrokenToolCallError` / `InvalidMetricSelectorError` failures, raw 45-line debug log dumps, and redundant multi-agent retries.
- **Healed Mode (After):** Schema-guarded tool calls, filtered `severity="ERROR"` log retrieval, sliding-window context pruning, and zero-failure verification.

## Demo

- **Live Hosted War Room (Vercel):** https://chaos-agent-sentry.vercel.app
- **Local War Room:** `http://localhost:4010`

![AEGIS-9 War Room A/B Benchmark](https://raw.githubusercontent.com/subratsahu3/chaos-agent-sentry/main/screenshots/aegis9-war-room.png)

## Code

- **GitHub Repository:** https://github.com/subratsahu3/chaos-agent-sentry

## How I Traced My Agent with Sentry

1. **SDK & GenAI Collection:** Initialized `@sentry/node` in `src/instrument.ts` with `tracesSampleRate: 1.0`, `sendDefaultPii: true`, and `Sentry.openAIIntegration({ recordInputs: true, recordOutputs: true })`, plus `Sentry.instrumentOpenAiClient(client)` for ESM compatibility with any OpenAI-compatible provider.
2. **Multi-Agent Hierarchy:** Wrapped each agent (`ChaosTriageAgent`, `GuardedHealerAgent`, `RedTeamVerifierAgent`) in `gen_ai.invoke_agent` spans (`gen_ai.agent.name`, `gen_ai.request.model`).
3. **Tool Execution Spans & Error Capture:** Wrapped every tool invocation in `gen_ai.execute_tool` spans recording `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.input`, and `gen_ai.tool.output`, and reported failing tool executions with `Sentry.captureException`.
4. **Conversations:** Attached `gen_ai.conversation.id` across every agent, LLM, and tool span in a run so multi-turn reasoning chains appear stitched together in Sentry's Conversations view.

## What the Traces Showed

Running the A/B Benchmark on `checkout-502` (**Checkout Gateway 502 Reset Cascade**) produced:

| Metric | Chaos Mode (Before) | Healed Mode (After) | Delta |
|---|---:|---:|---:|
| **Total Tokens** | `7,849` | `1,160` | **85% reduction (`6,689` tokens saved)** |
| **Broken Tool Calls** | `2` (`BrokenToolCallError`, `InvalidMetricSelectorError`) | `0` | **100% eliminated** |
| **Root Cause Found** | `keepAliveTimeoutMs=5000` < ALB `60000` | `keepAliveTimeoutMs=75000` | Verified via `run_smoke_test` |

The Sentry waterfall immediately exposed why Chaos Mode was expensive:
1. Two consecutive `gen_ai.execute_tool` spans failed (`fetch_service_logs` missing `service`, `query_metrics` passing a string instead of `string[]`), forcing a full retry cycle.
2. The retry call dumped 45 noisy `DEBUG` heartbeat lines into `gen_ai.input.messages`, bloating input tokens on every subsequent turn, including the downstream `RedTeamVerifierAgent`.

## Traces and Screenshots

### 1. Full 21-Span Trace Waterfall (Chaos vs. Healed Side-by-Side)
Notice the two failing red `gen_ai.execute_tool` spans (`fetch_service_logs` and `query_metrics`) inside `ChaosTriageAgent` (`504.39ms`) vs. the clean `GuardedHealerAgent` run (`137.68ms`) in the same trace (`530d4791518944d1a0e201ed2068d55b`):

![Sentry 21-Span Trace Waterfall](https://raw.githubusercontent.com/subratsahu3/chaos-agent-sentry/main/screenshots/sentry-trace-waterfall.png)

### 2. Sentry Explore → Agents → Conversations (Multi-Turn Comparison)
Each Chaos vs. Healed run shares a `gen_ai.conversation.id`, making the `2 errors -> 0 errors` and `1.00s -> 134.68ms` improvement immediately visible in Sentry Conversations:

![Sentry Explore Agents Conversations](https://raw.githubusercontent.com/subratsahu3/chaos-agent-sentry/main/screenshots/sentry-conversations.png)

### 3. Sentry Explore → Agents → LLM Calls & Tool Breakdown
Aggregated agent runs (`ChaosTriageAgent`, `GuardedHealerAgent`, `RedTeamVerifierAgent`), tool call counts, and inspected `gen_ai.output.messages`:

![Sentry Explore Agents LLM Calls](https://raw.githubusercontent.com/subratsahu3/chaos-agent-sentry/main/screenshots/sentry-explore-agents.png)

### 4. AEGIS-9 War Room A/B Benchmark
![AEGIS-9 War Room A/B Benchmark](https://raw.githubusercontent.com/subratsahu3/chaos-agent-sentry/main/screenshots/aegis9-war-room.png)

## Bonus

- **Conversations:** Multi-agent handoffs (`ChaosTriageAgent` / `GuardedHealerAgent` -> `RedTeamVerifierAgent`) share `gen_ai.conversation.id` so every turn is replayable in Sentry Conversations.
- **Broken Tool Calls Caught:** Deliberately surfaces real schema mismatches (`BrokenToolCallError`, `InvalidMetricSelectorError`) as failed `gen_ai.execute_tool` spans + Sentry Exceptions, then eliminates them in Healed Mode.
- **Wasted Tokens Eliminated:** Side-by-side A/B benchmark proves an **85% token reduction** (`7,849` -> `1,160` tokens) by replacing unbounded `severity="ALL"` dumps with `severity="ERROR", limit=5` and sliding-window pruning.
