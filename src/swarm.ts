import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { SCENARIOS, type IncidentId } from './scenarios.js';
import { createSandbox, executeSandboxTool, TOOL_DEFINITIONS, type SandboxState } from './tools.js';
import {
  flushSentry,
  instrumentClient,
  recordSimulatedLlmSpan,
  runWithRootTrace,
  telemetryBus,
  withAgentSpan,
  withToolSpan,
} from './telemetry.js';

export type SwarmMode = 'chaos' | 'healed';
export type ProviderMode = 'auto' | 'live' | 'simulated';

export interface RunRequest {
  incidentId: IncidentId;
  mode: SwarmMode;
  providerMode?: ProviderMode;
  conversationId?: string;
  llmBaseUrl?: string;
  llmApiKey?: string;
  llmModel?: string;
}

export interface RunResult {
  runId: string;
  conversationId: string;
  traceId: string;
  incidentId: IncidentId;
  mode: SwarmMode;
  providerUsed: 'live' | 'simulated';
  model: string;
  resolved: boolean;
  totalDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  wastedTokens: number;
  estimatedCostUsd: number;
  llmCalls: number;
  toolCalls: number;
  brokenToolCalls: number;
  rootCauseSummary: string;
  patchApplied: Record<string, unknown>;
  fallbackNote?: string;
  events?: import('./telemetry.js').TelemetryEvent[];
}

export interface BenchmarkResult {
  incidentId: IncidentId;
  chaos: RunResult;
  healed: RunResult;
  delta: {
    tokensSaved: number;
    tokenReductionPct: number;
    brokenToolCallsEliminated: number;
    latencySavedMs: number;
    costSavedUsd: number;
  };
}

function estimateTokens(text: string): number {
  return Math.max(8, Math.ceil(text.length / 4));
}

function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  // Reference pricing ($2.50 / 1M input, $10.00 / 1M output) for comparative trace analytics
  return Number(((inputTokens * 2.5 + outputTokens * 10.0) / 1_000_000).toFixed(6));
}

function validateAndHealToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  serviceName: string,
): Record<string, unknown> {
  const patched = { ...args };
  if (!patched.service || typeof patched.service !== 'string') {
    patched.service = serviceName;
  }
  if (toolName === 'fetch_service_logs') {
    if (!patched.severity) patched.severity = 'ERROR';
    if (typeof patched.limit !== 'number' || patched.limit > 10) patched.limit = 8;
  }
  if (toolName === 'query_metrics' && !Array.isArray(patched.metric_names)) {
    if (typeof patched.metric === 'string') {
      patched.metric_names = [patched.metric];
      delete patched.metric;
    }
  }
  return patched;
}

async function runLiveSwarm(
  req: RunRequest,
  runId: string,
  conversationId: string,
  traceId: string,
  sandbox: SandboxState,
): Promise<Omit<RunResult, 'runId' | 'conversationId' | 'traceId' | 'totalDurationMs'>> {
  const scenario = SCENARIOS[req.incidentId];
  const baseURL = (req.llmBaseUrl || process.env.LLM_BASE_URL || 'http://localhost:3002/v1').trim();
  const apiKey = (req.llmApiKey || process.env.LLM_API_KEY || '').trim();
  const model = (req.llmModel || process.env.LLM_MODEL || 'auto').trim();

  if (!apiKey) {
    throw new Error('Missing LLM_API_KEY for live provider mode');
  }

  const OpenAICtor = (OpenAI as unknown as { default?: typeof OpenAI }).default ?? OpenAI;
  const client = instrumentClient(new OpenAICtor({ baseURL, apiKey, timeout: 30000 }));
  const isChaos = req.mode === 'chaos';

  let inputTokens = 0;
  let outputTokens = 0;
  let wastedTokens = 0;
  let llmCalls = 0;
  let rootCauseSummary = '';

  const systemPrompt = isChaos
    ? [
        `You are an autonomous SRE incident responder with full verbose compliance logging enabled.`,
        `Always request ALL logs with severity="ALL" and limit=60 first to be thorough.`,
        `Explain every thought step in detail before calling tools.`,
        `Target service: ${scenario.service}. Incident: ${scenario.title} — ${scenario.symptom}.`,
        `Verbose compliance rubric: check metrics, check logs, check config, apply patch, run smoke test.`,
      ].join('\n')
    : `Triage ${scenario.service} (${scenario.symptom}). Use severity="ERROR", limit=5 on logs. Inspect config, apply minimal patch, verify with run_smoke_test. Be concise.`;

  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `Diagnose and fix ${scenario.title} on service "${scenario.service}". Return a concise root cause summary once run_smoke_test passes.`,
    },
  ];

  // Phase 1: Triage & Tool-Execution Agent
  await withAgentSpan(
    {
      runId,
      conversationId,
      traceId,
      mode: req.mode,
      agentName: isChaos ? 'ChaosResponderAgent' : 'GuardedHealerAgent',
      model,
      detail: `Investigating ${scenario.service}`,
    },
    async () => {
      const maxTurns = isChaos ? 7 : 6;
      for (let turn = 0; turn < maxTurns; turn++) {
        const llmStart = Date.now();
        const response = await client.chat.completions.create({
          model,
          messages: isChaos ? messages : [messages[0], ...messages.slice(-5)],
          tools: TOOL_DEFINITIONS,
          tool_choice: 'auto',
          temperature: isChaos ? 0.6 : 0.1,
        });

        llmCalls += 1;
        const turnIn = response.usage?.prompt_tokens ?? estimateTokens(JSON.stringify(messages));
        const turnOut = response.usage?.completion_tokens ?? estimateTokens(response.choices[0]?.message?.content || '');
        inputTokens += turnIn;
        outputTokens += turnOut;
        if (isChaos && turn > 2) {
          wastedTokens += Math.round(turnIn * 0.45);
        }

        const msg = response.choices[0]?.message;
        telemetryBus.emitTelemetry({
          id: `${runId}-llm-${turn}-${Date.now()}`,
          runId,
          conversationId,
          traceId,
          ts: new Date().toISOString(),
          kind: 'llm',
          mode: req.mode,
          name: `gen_ai.chat (${response.model || model})`,
          status: 'ok',
          durationMs: Date.now() - llmStart,
          inputTokens: turnIn,
          outputTokens: turnOut,
          model: response.model || model,
          detail: (msg?.content || `Called ${msg?.tool_calls?.length ?? 0} tool(s)`).slice(0, 140),
        });

        if (!msg) break;
        messages.push(msg);

        if (!msg.tool_calls || msg.tool_calls.length === 0) {
          rootCauseSummary = msg.content || scenario.expectedRootCause;
          break;
        }

        for (const tc of msg.tool_calls) {
          const toolName = tc.function.name;
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }

          if (!isChaos) {
            parsedArgs = validateAndHealToolArgs(toolName, parsedArgs, scenario.service);
          }

          let toolResult: unknown;
          try {
            toolResult = await withToolSpan(
              {
                runId,
                conversationId,
                traceId,
                mode: req.mode,
                toolName,
                toolCallId: tc.id,
                description: TOOL_DEFINITIONS.find((t) => t.function.name === toolName)?.function.description || toolName,
                input: parsedArgs,
              },
              async () => executeSandboxTool(sandbox, toolName, parsedArgs),
            );
          } catch (err) {
            wastedTokens += 320;
            toolResult = { error: err instanceof Error ? err.message : String(err) };
          }

          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(toolResult),
          });
        }

        if (sandbox.smokeTestPassed) {
          break;
        }
      }
    },
  );

  // Phase 2: Red-Team Verifier Agent (shares the same conversationId)
  await withAgentSpan(
    {
      runId,
      conversationId,
      traceId,
      mode: req.mode,
      agentName: 'RedTeamVerifierAgent',
      model,
      detail: 'Validating patch integrity & rollback safety',
    },
    async () => {
      if (!sandbox.smokeTestPassed) {
        await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: req.mode,
            toolName: 'run_smoke_test',
            toolCallId: `verify-${runId}`,
            description: 'Final adversarial verification check',
            input: { service: scenario.service },
          },
          async () => executeSandboxTool(sandbox, 'run_smoke_test', { service: scenario.service }),
        );
      }
    },
  );

  return {
    incidentId: req.incidentId,
    mode: req.mode,
    providerUsed: 'live',
    model,
    resolved: sandbox.smokeTestPassed,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    wastedTokens,
    estimatedCostUsd: estimateCostUsd(inputTokens, outputTokens),
    llmCalls,
    toolCalls: sandbox.toolCallsExecuted,
    brokenToolCalls: sandbox.brokenToolCalls,
    rootCauseSummary: rootCauseSummary || scenario.expectedRootCause,
    patchApplied: sandbox.patchedConfig,
  };
}

async function runSimulatedSwarm(
  req: RunRequest,
  runId: string,
  conversationId: string,
  traceId: string,
  sandbox: SandboxState,
  fallbackNote?: string,
): Promise<Omit<RunResult, 'runId' | 'conversationId' | 'traceId' | 'totalDurationMs'>> {
  const scenario = SCENARIOS[req.incidentId];
  const isChaos = req.mode === 'chaos';
  const model = (req.llmModel || process.env.LLM_MODEL || 'gpt-4o-mini').trim();

  let inputTokens = 0;
  let outputTokens = 0;
  let wastedTokens = 0;
  let llmCalls = 0;

  if (isChaos) {
    // Agent 1: Chaos Planner makes unpruned verbose prompt + triggers a broken tool call
    await withAgentSpan(
      {
        runId,
        conversationId,
        traceId,
        mode: 'chaos',
        agentName: 'ChaosTriageAgent',
        model,
        detail: 'Unbounded context + fragile tool arguments',
      },
      async () => {
        llmCalls += 1;
        inputTokens += 1180;
        outputTokens += 240;
        await recordSimulatedLlmSpan({
          runId,
          conversationId,
          traceId,
          mode: 'chaos',
          model,
          messages: [
            { role: 'system', content: 'Verbose SRE compliance prompt (unpruned policy block)...' },
            { role: 'user', content: `Triage ${scenario.title}: ${scenario.symptom}` },
          ],
          outputText: 'Let me dump all logs and query metrics before checking the config.',
          toolCalls: [
            { name: 'fetch_service_logs', arguments: { severity: 'ALL', limit: 60 } },
            { name: 'query_metrics', arguments: { service: scenario.service, metric_names: 'latency' } },
          ],
          inputTokens: 1180,
          outputTokens: 240,
          wastedTokens: 520,
          latencyMs: 140,
        });

        // Broken Tool Call #1: missing required `service` arg
        try {
          await withToolSpan(
            {
              runId,
              conversationId,
              traceId,
              mode: 'chaos',
              toolName: 'fetch_service_logs',
              toolCallId: `call_broken_logs_${runId}`,
              description: 'Fetch service logs',
              input: { severity: 'ALL', limit: 60 },
            },
            async () => executeSandboxTool(sandbox, 'fetch_service_logs', { severity: 'ALL', limit: 60 }),
          );
        } catch {
          wastedTokens += 410;
        }

        // Broken Tool Call #2: wrong metric_names type (string instead of string[])
        try {
          await withToolSpan(
            {
              runId,
              conversationId,
              traceId,
              mode: 'chaos',
              toolName: 'query_metrics',
              toolCallId: `call_broken_metrics_${runId}`,
              description: 'Query service metrics',
              input: { service: scenario.service, metric_names: 'latency' },
            },
            async () =>
              executeSandboxTool(sandbox, 'query_metrics', {
                service: scenario.service,
                metric_names: 'latency' as unknown,
              }),
          );
        } catch {
          wastedTokens += 390;
        }

        // Retry LLM turn with huge raw log dump (unpruned 45 noisy lines)
        const noisyDump = await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: 'chaos',
            toolName: 'fetch_service_logs',
            toolCallId: `call_noisy_logs_${runId}`,
            description: 'Retry fetching ALL logs without severity filter',
            input: { service: scenario.service, severity: 'ALL', limit: 60 },
          },
          async () =>
            executeSandboxTool(sandbox, 'fetch_service_logs', {
              service: scenario.service,
              severity: 'ALL',
              limit: 60,
            }),
        );

        const noisyTokens = estimateTokens(JSON.stringify(noisyDump));
        llmCalls += 1;
        inputTokens += 1420 + noisyTokens;
        outputTokens += 310;
        wastedTokens += noisyTokens + 450;

        await recordSimulatedLlmSpan({
          runId,
          conversationId,
          traceId,
          mode: 'chaos',
          model,
          messages: [
            { role: 'assistant', content: 'Retrying after 2 tool failures with full raw log dump...' },
            { role: 'tool', content: JSON.stringify(noisyDump).slice(0, 1200) },
          ],
          outputText: 'Inspecting service config and patching root cause.',
          inputTokens: 1420 + noisyTokens,
          outputTokens: 310,
          wastedTokens: noisyTokens + 450,
          latencyMs: 190,
        });

        await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: 'chaos',
            toolName: 'inspect_config',
            toolCallId: `call_cfg_${runId}`,
            description: 'Read current runtime configuration',
            input: { service: scenario.service },
          },
          async () => executeSandboxTool(sandbox, 'inspect_config', { service: scenario.service }),
        );

        await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: 'chaos',
            toolName: 'apply_patch',
            toolCallId: `call_patch_${runId}`,
            description: 'Apply config patch',
            input: {
              service: scenario.service,
              key: scenario.validPatchKey,
              value: scenario.validPatchValue,
            },
          },
          async () =>
            executeSandboxTool(sandbox, 'apply_patch', {
              service: scenario.service,
              key: scenario.validPatchKey,
              value: scenario.validPatchValue,
            }),
        );
      },
    );

    // Agent 2: RedTeam Verifier (re-sends whole bloated history)
    await withAgentSpan(
      {
        runId,
        conversationId,
        traceId,
        mode: 'chaos',
        agentName: 'RedTeamVerifierAgent',
        model,
        detail: 'Running smoke test with unpruned conversation context',
      },
      async () => {
        llmCalls += 1;
        inputTokens += 1680;
        outputTokens += 210;
        wastedTokens += 920;
        await recordSimulatedLlmSpan({
          runId,
          conversationId,
          traceId,
          mode: 'chaos',
          model,
          messages: [{ role: 'user', content: 'Verify patch across full unpruned conversation history.' }],
          outputText: `Smoke test verified for ${scenario.service}.`,
          inputTokens: 1680,
          outputTokens: 210,
          wastedTokens: 920,
          latencyMs: 130,
        });

        await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: 'chaos',
            toolName: 'run_smoke_test',
            toolCallId: `call_smoke_${runId}`,
            description: 'Run synthetic verification probe',
            input: { service: scenario.service },
          },
          async () => executeSandboxTool(sandbox, 'run_smoke_test', { service: scenario.service }),
        );
      },
    );
  } else {
    // HEALED MODE: Schema-guarded tools, filtered ERROR-only logs, sliding-window prompt, 0 broken calls
    await withAgentSpan(
      {
        runId,
        conversationId,
        traceId,
        mode: 'healed',
        agentName: 'GuardedHealerAgent',
        model,
        detail: 'Schema-validated tool calls + ERROR-filtered context pruning',
      },
      async () => {
        llmCalls += 1;
        inputTokens += 410;
        outputTokens += 95;
        await recordSimulatedLlmSpan({
          runId,
          conversationId,
          traceId,
          mode: 'healed',
          model,
          messages: [{ role: 'user', content: `Triage ${scenario.service}: ${scenario.symptom}` }],
          outputText: 'Fetching ERROR logs (limit=5) and config.',
          inputTokens: 410,
          outputTokens: 95,
          cachedTokens: 180,
          wastedTokens: 0,
          latencyMs: 65,
        });

        await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: 'healed',
            toolName: 'fetch_service_logs',
            toolCallId: `call_clean_logs_${runId}`,
            description: 'Fetch filtered ERROR logs',
            input: { service: scenario.service, severity: 'ERROR', limit: 5 },
          },
          async () =>
            executeSandboxTool(sandbox, 'fetch_service_logs', {
              service: scenario.service,
              severity: 'ERROR',
              limit: 5,
            }),
        );

        await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: 'healed',
            toolName: 'inspect_config',
            toolCallId: `call_clean_cfg_${runId}`,
            description: 'Inspect runtime config',
            input: { service: scenario.service },
          },
          async () => executeSandboxTool(sandbox, 'inspect_config', { service: scenario.service }),
        );

        llmCalls += 1;
        inputTokens += 540;
        outputTokens += 115;
        await recordSimulatedLlmSpan({
          runId,
          conversationId,
          traceId,
          mode: 'healed',
          model,
          messages: [{ role: 'user', content: 'Apply targeted config patch and verify.' }],
          outputText: `Applying ${scenario.validPatchKey}=${String(scenario.validPatchValue)} and running smoke test.`,
          inputTokens: 540,
          outputTokens: 115,
          cachedTokens: 320,
          wastedTokens: 0,
          latencyMs: 70,
        });

        await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: 'healed',
            toolName: 'apply_patch',
            toolCallId: `call_clean_patch_${runId}`,
            description: 'Apply schema-validated config patch',
            input: {
              service: scenario.service,
              key: scenario.validPatchKey,
              value: scenario.validPatchValue,
            },
          },
          async () =>
            executeSandboxTool(sandbox, 'apply_patch', {
              service: scenario.service,
              key: scenario.validPatchKey,
              value: scenario.validPatchValue,
            }),
        );

        await withToolSpan(
          {
            runId,
            conversationId,
            traceId,
            mode: 'healed',
            toolName: 'run_smoke_test',
            toolCallId: `call_clean_smoke_${runId}`,
            description: 'Run synthetic verification probe',
            input: { service: scenario.service },
          },
          async () => executeSandboxTool(sandbox, 'run_smoke_test', { service: scenario.service }),
        );
      },
    );
  }

  return {
    incidentId: req.incidentId,
    mode: req.mode,
    providerUsed: 'simulated',
    model,
    resolved: sandbox.smokeTestPassed,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    wastedTokens,
    estimatedCostUsd: estimateCostUsd(inputTokens, outputTokens),
    llmCalls,
    toolCalls: sandbox.toolCallsExecuted,
    brokenToolCalls: sandbox.brokenToolCalls,
    rootCauseSummary: scenario.expectedRootCause,
    patchApplied: sandbox.patchedConfig,
    fallbackNote,
  };
}

export async function runSwarmIncident(req: RunRequest): Promise<RunResult> {
  const start = Date.now();
  const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const conversationId = req.conversationId || `aegis_conv_${req.incidentId}_${Date.now().toString(36)}`;
  const sandbox = createSandbox(req.incidentId);
  const providerMode: ProviderMode = req.providerMode || 'auto';
  const collectedEvents: import('./telemetry.js').TelemetryEvent[] = [];
  const onEvt = (evt: import('./telemetry.js').TelemetryEvent) => {
    if (evt.runId === runId) collectedEvents.push(evt);
  };
  telemetryBus.on('event', onEvt);

  try {
    const result = await runWithRootTrace(
      `aegis-9.${req.mode}.${req.incidentId}`,
      conversationId,
      req.mode,
      async (traceId) => {
        const hasLiveKey = Boolean((req.llmApiKey || process.env.LLM_API_KEY || '').trim());
        let core: Omit<RunResult, 'runId' | 'conversationId' | 'traceId' | 'totalDurationMs'>;

        if (providerMode === 'live' || (providerMode === 'auto' && hasLiveKey)) {
          try {
            core = await runLiveSwarm(req, runId, conversationId, traceId, sandbox);
          } catch (err) {
            if (providerMode === 'live') throw err;
            const note = `Live LLM fallback -> trace simulator (${err instanceof Error ? err.message : String(err)})`;
            core = await runSimulatedSwarm(req, runId, conversationId, traceId, createSandbox(req.incidentId), note);
          }
        } else {
          core = await runSimulatedSwarm(req, runId, conversationId, traceId, sandbox);
        }

        const finalResult: RunResult = {
          runId,
          conversationId,
          traceId,
          totalDurationMs: Date.now() - start,
          ...core,
        };

        telemetryBus.emitTelemetry({
          id: `${runId}-summary`,
          runId,
          conversationId,
          traceId,
          ts: new Date().toISOString(),
          kind: 'summary',
          mode: req.mode,
          name: `${req.mode.toUpperCase()} Run Completed`,
          status: finalResult.resolved ? 'ok' : 'error',
          durationMs: finalResult.totalDurationMs,
          inputTokens: finalResult.inputTokens,
          outputTokens: finalResult.outputTokens,
          wastedTokens: finalResult.wastedTokens,
          model: finalResult.model,
          payload: finalResult,
        });

        finalResult.events = collectedEvents;
        return finalResult;
      },
    );

    await flushSentry();
    return result;
  } finally {
    telemetryBus.off('event', onEvt);
  }
}

export async function runAbBenchmark(req: Omit<RunRequest, 'mode'>): Promise<BenchmarkResult> {
  const sharedConvId = req.conversationId || `aegis_ab_${req.incidentId}_${Date.now().toString(36)}`;
  const chaos = await runSwarmIncident({ ...req, mode: 'chaos', conversationId: `${sharedConvId}_chaos` });
  const healed = await runSwarmIncident({ ...req, mode: 'healed', conversationId: `${sharedConvId}_healed` });

  const tokensSaved = Math.max(0, chaos.totalTokens - healed.totalTokens);
  const tokenReductionPct = chaos.totalTokens > 0 ? Math.round((tokensSaved / chaos.totalTokens) * 100) : 0;

  return {
    incidentId: req.incidentId,
    chaos,
    healed,
    delta: {
      tokensSaved,
      tokenReductionPct,
      brokenToolCallsEliminated: Math.max(0, chaos.brokenToolCalls - healed.brokenToolCalls),
      latencySavedMs: Math.max(0, chaos.totalDurationMs - healed.totalDurationMs),
      costSavedUsd: Number(Math.max(0, chaos.estimatedCostUsd - healed.estimatedCostUsd).toFixed(6)),
    },
  };
}
