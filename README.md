# AEGIS-9 — Adversarial Multi-Agent Swarm & Sentry Agent Flight Recorder

Built for the **Sentry Agent Tracing Challenge** (`#devchallenge #sentrychallenge`).

**Live Demo:** https://chaos-agent-sentry.vercel.app

AEGIS-9 is a multi-agent SRE incident responder with a live War-Room UI that runs the **exact same outage investigation** in two modes — **Chaos Mode (Before)** and **Healed Mode (After)** — and instruments every turn, LLM call, tool call, broken tool failure, and conversation thread into **Sentry AI Agent Monitoring** (`@sentry/node`).

## What Sentry Agent Tracing Captures
- **Pipeline & Multi-Agent Spans (`gen_ai.invoke_agent`)**: `ChaosTriageAgent`, `GuardedHealerAgent`, and `RedTeamVerifierAgent`.
- **LLM Spans (`gen_ai.chat`)**: Automatic `Sentry.openAIIntegration` + `Sentry.instrumentOpenAiClient` capturing `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.input.messages`, `gen_ai.output.messages`, and model latency. Works with **FreeLLMAPI** (`http://localhost:3002/v1`) or OpenAI.
- **Tool Spans (`gen_ai.execute_tool`)**: Captures `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.input`, `gen_ai.tool.output`, and captures broken tool calls (`BrokenToolCallError`, `InvalidMetricSelectorError`) via `Sentry.captureException`.
- **Conversations (`gen_ai.conversation.id`)**: Links multi-turn reasoning across agents and tool retries into Sentry Conversations.

## Quick Start
```powershell
cd D:\Subrat\chaos-agent-sentry
cp .env.example .env
# Add your SENTRY_DSN (and optionally LLM_API_KEY for FreeLLMAPI/OpenAI)
npm install
npm run build
npm start
```
Open `http://localhost:4010` and click **Run A/B Benchmark (Chaos vs Healed)**.
