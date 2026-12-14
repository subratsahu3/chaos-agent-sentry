import 'dotenv/config';
import * as Sentry from '@sentry/node';
import { EventEmitter } from 'node:events';
import type { OpenAI } from 'openai';

export interface TelemetryEvent {
  id: string;
  runId: string;
  conversationId: string;
  traceId?: string;
  ts: string;
  kind: 'agent' | 'llm' | 'tool' | 'error' | 'summary';
  mode: 'chaos' | 'healed';
  name: string;
  status: 'running' | 'ok' | 'error';
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  wastedTokens?: number;
  model?: string;
  detail?: string;
  payload?: unknown;
}

class TelemetryBus extends EventEmitter {
  emitTelemetry(evt: TelemetryEvent): void {
    this.emit('event', evt);
  }
}

export const telemetryBus = new TelemetryBus();

let sentryInitialized = false;
let activeDsn = (process.env.SENTRY_DSN || '').trim();

export function initSentry(overrideDsn?: string): { enabled: boolean; dsnMasked: string } {
  const dsn = (overrideDsn ?? activeDsn).trim();
  activeDsn = dsn;

  if (!sentryInitialized && dsn) {
    Sentry.init({
      dsn,
      environment: process.env.SENTRY_ENVIRONMENT || 'development',
      release: process.env.SENTRY_RELEASE || 'aegis-9@1.0.0',
      tracesSampleRate: 1.0,
      sendDefaultPii: true,
      integrations: [
        Sentry.openAIIntegration({
          recordInputs: true,
          recordOutputs: true,
        }),
      ],
    });
    sentryInitialized = true;
  }

  const masked = dsn
    ? dsn.replace(/(https?:\/\/[^:@]+)(@.*)/, (_, head, tail) => `${head.slice(0, 14)}...${tail}`)
    : '';
  return { enabled: Boolean(dsn && sentryInitialized), dsnMasked: masked };
}

export function getSentryStatus(): { enabled: boolean; initialized: boolean; dsnMasked: string } {
  const masked = activeDsn
    ? activeDsn.replace(/(https?:\/\/[^:@]+)(@.*)/, (_, head, tail) => `${head.slice(0, 14)}...${tail}`)
    : '';
  return {
    enabled: Boolean(activeDsn && sentryInitialized),
    initialized: sentryInitialized,
    dsnMasked: masked,
  };
}

export function instrumentClient(client: OpenAI): OpenAI {
  return Sentry.instrumentOpenAiClient(client, {
    recordInputs: true,
    recordOutputs: true,
  });
}

export async function runWithRootTrace<T>(
  name: string,
  conversationId: string,
  mode: 'chaos' | 'healed',
  fn: (traceId: string) => Promise<T>,
): Promise<T> {
  return Sentry.withScope(async (scope) => {
    scope.setTag('aegis.mode', mode);
    scope.setTag('gen_ai.conversation.id', conversationId);
    scope.setAttribute('gen_ai.conversation.id', conversationId);
    return Sentry.startSpan(
      {
        name,
        op: 'ai.pipeline',
        attributes: {
          'gen_ai.conversation.id': conversationId,
          'gen_ai.pipeline.name': 'aegis-9-swarm',
          'aegis.mode': mode,
        },
      },
      async (span) => {
        const traceId = span.spanContext().traceId;
        return fn(traceId);
      },
    );
  });
}

export async function withAgentSpan<T>(
  opts: {
    runId: string;
    conversationId: string;
    traceId?: string;
    mode: 'chaos' | 'healed';
    agentName: string;
    model: string;
    detail?: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  const evtId = `${opts.runId}-agent-${opts.agentName}-${start}`;
  telemetryBus.emitTelemetry({
    id: evtId,
    runId: opts.runId,
    conversationId: opts.conversationId,
    traceId: opts.traceId,
    ts: new Date().toISOString(),
    kind: 'agent',
    mode: opts.mode,
    name: opts.agentName,
    status: 'running',
    model: opts.model,
    detail: opts.detail,
  });

  return Sentry.startSpan(
    {
      name: `invoke_agent ${opts.agentName}`,
      op: 'gen_ai.invoke_agent',
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': opts.agentName,
        'gen_ai.conversation.id': opts.conversationId,
        'gen_ai.request.model': opts.model,
        'gen_ai.system': 'openai',
        'aegis.mode': opts.mode,
      },
    },
    async (span) => {
      try {
        const result = await fn();
        const durationMs = Date.now() - start;
        span.setStatus({ code: 1 });
        telemetryBus.emitTelemetry({
          id: evtId,
          runId: opts.runId,
          conversationId: opts.conversationId,
          traceId: opts.traceId,
          ts: new Date().toISOString(),
          kind: 'agent',
          mode: opts.mode,
          name: opts.agentName,
          status: 'ok',
          durationMs,
          model: opts.model,
          detail: opts.detail,
        });
        return result;
      } catch (err) {
        const durationMs = Date.now() - start;
        span.setStatus({ code: 2, message: err instanceof Error ? err.message : String(err) });
        Sentry.captureException(err);
        telemetryBus.emitTelemetry({
          id: evtId,
          runId: opts.runId,
          conversationId: opts.conversationId,
          traceId: opts.traceId,
          ts: new Date().toISOString(),
          kind: 'agent',
          mode: opts.mode,
          name: opts.agentName,
          status: 'error',
          durationMs,
          model: opts.model,
          detail: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },
  );
}

export async function withToolSpan<T>(
  opts: {
    runId: string;
    conversationId: string;
    traceId?: string;
    mode: 'chaos' | 'healed';
    toolName: string;
    toolCallId: string;
    description: string;
    input: unknown;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  const evtId = `${opts.runId}-tool-${opts.toolCallId}`;
  const serializedInput = JSON.stringify(opts.input);

  telemetryBus.emitTelemetry({
    id: evtId,
    runId: opts.runId,
    conversationId: opts.conversationId,
    traceId: opts.traceId,
    ts: new Date().toISOString(),
    kind: 'tool',
    mode: opts.mode,
    name: opts.toolName,
    status: 'running',
    detail: serializedInput,
  });

  return Sentry.startSpan(
    {
      name: `execute_tool ${opts.toolName}`,
      op: 'gen_ai.execute_tool',
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': opts.toolName,
        'gen_ai.tool.call.id': opts.toolCallId,
        'gen_ai.tool.type': 'function',
        'gen_ai.tool.description': opts.description,
        'gen_ai.tool.input': serializedInput,
        'gen_ai.conversation.id': opts.conversationId,
        'aegis.mode': opts.mode,
      },
    },
    async (span) => {
      try {
        const result = await fn();
        const durationMs = Date.now() - start;
        const serializedOutput = JSON.stringify(result);
        span.setAttribute('gen_ai.tool.output', serializedOutput.slice(0, 8000));
        span.setStatus({ code: 1 });
        telemetryBus.emitTelemetry({
          id: evtId,
          runId: opts.runId,
          conversationId: opts.conversationId,
          traceId: opts.traceId,
          ts: new Date().toISOString(),
          kind: 'tool',
          mode: opts.mode,
          name: opts.toolName,
          status: 'ok',
          durationMs,
          detail: `${serializedInput} -> ${serializedOutput.slice(0, 140)}`,
        });
        return result;
      } catch (err) {
        const durationMs = Date.now() - start;
        const message = err instanceof Error ? err.message : String(err);
        span.setAttribute('gen_ai.tool.output', JSON.stringify({ error: message }));
        span.setStatus({ code: 2, message });
        Sentry.captureException(err, {
          tags: {
            'gen_ai.tool.name': opts.toolName,
            'gen_ai.conversation.id': opts.conversationId,
            'aegis.mode': opts.mode,
          },
        });
        telemetryBus.emitTelemetry({
          id: evtId,
          runId: opts.runId,
          conversationId: opts.conversationId,
          traceId: opts.traceId,
          ts: new Date().toISOString(),
          kind: 'error',
          mode: opts.mode,
          name: `${opts.toolName} [BROKEN TOOL CALL]`,
          status: 'error',
          durationMs,
          detail: message,
        });
        throw err;
      }
    },
  );
}

export async function recordSimulatedLlmSpan(opts: {
  runId: string;
  conversationId: string;
  traceId?: string;
  mode: 'chaos' | 'healed';
  model: string;
  messages: unknown[];
  outputText: string;
  toolCalls?: unknown[];
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  wastedTokens?: number;
  latencyMs: number;
}): Promise<void> {
  await Sentry.startSpan(
    {
      name: `chat ${opts.model}`,
      op: 'gen_ai.chat',
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.system': 'openai',
        'gen_ai.request.model': opts.model,
        'gen_ai.response.model': opts.model,
        'gen_ai.conversation.id': opts.conversationId,
        'gen_ai.input.messages': JSON.stringify(opts.messages).slice(0, 10000),
        'gen_ai.output.messages': JSON.stringify([
          { role: 'assistant', content: opts.outputText, tool_calls: opts.toolCalls ?? [] },
        ]),
        'gen_ai.usage.input_tokens': opts.inputTokens,
        'gen_ai.usage.output_tokens': opts.outputTokens,
        'gen_ai.usage.total_tokens': opts.inputTokens + opts.outputTokens,
        'gen_ai.usage.input_tokens.cached': opts.cachedTokens ?? 0,
        'aegis.wasted_tokens': opts.wastedTokens ?? 0,
      },
    },
    async () => {
      await new Promise((r) => setTimeout(r, opts.latencyMs));
    },
  );

  telemetryBus.emitTelemetry({
    id: `${opts.runId}-llm-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    runId: opts.runId,
    conversationId: opts.conversationId,
    traceId: opts.traceId,
    ts: new Date().toISOString(),
    kind: 'llm',
    mode: opts.mode,
    name: `gen_ai.chat (${opts.model})`,
    status: 'ok',
    durationMs: opts.latencyMs,
    inputTokens: opts.inputTokens,
    outputTokens: opts.outputTokens,
    cachedTokens: opts.cachedTokens ?? 0,
    wastedTokens: opts.wastedTokens ?? 0,
    model: opts.model,
    detail: opts.outputText.slice(0, 140),
  });
}

export async function flushSentry(): Promise<void> {
  if (sentryInitialized) {
    await Sentry.flush(2000);
  }
}
