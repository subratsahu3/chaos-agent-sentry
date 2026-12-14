import { beforeAll, describe, expect, it } from 'vitest';
import * as Sentry from '@sentry/node';
import { runAbBenchmark, runSwarmIncident } from './swarm.js';
import { createSandbox, executeSandboxTool } from './tools.js';

describe('AEGIS-9 Chaos vs Healed Agent Swarm & Sentry Span Schema', () => {
  const capturedTransactions: Array<{
    transaction?: string;
    spans?: Array<{ op?: string; description?: string; data?: Record<string, unknown> }>;
  }> = [];

  beforeAll(() => {
    Sentry.init({
      dsn: 'https://11111111111111111111111111111111@o0.ingest.sentry.io/0',
      tracesSampleRate: 1.0,
      transport: () => ({
        send: async () => ({ statusCode: 200 }),
        flush: async () => true,
      }),
      beforeSendTransaction(event) {
        capturedTransactions.push({
          transaction: event.transaction,
          spans: event.spans?.map((s) => ({
            op: s.op,
            description: s.description,
            data: s.data as Record<string, unknown>,
          })),
        });
        return event;
      },
    });
  });

  it('detects broken tool calls in sandbox when required arguments are invalid', () => {
    const sandbox = createSandbox('checkout-502');
    expect(() => executeSandboxTool(sandbox, 'fetch_service_logs', { severity: 'ALL' })).toThrow(/BrokenToolCallError/);
    expect(() => executeSandboxTool(sandbox, 'query_metrics', { service: 'checkout-api', metric_names: 'cpu' })).toThrow(/InvalidMetricSelectorError/);
    expect(sandbox.brokenToolCalls).toBe(2);
  });

  it('emits real Sentry gen_ai.invoke_agent, gen_ai.chat, gen_ai.execute_tool, and conversation.id spans', async () => {
    capturedTransactions.length = 0;
    const bench = await runAbBenchmark({ incidentId: 'checkout-502', providerMode: 'simulated' });

    expect(bench.chaos.resolved).toBe(true);
    expect(bench.healed.resolved).toBe(true);
    expect(bench.chaos.brokenToolCalls).toBeGreaterThan(0);
    expect(bench.healed.brokenToolCalls).toBe(0);
    expect(bench.healed.totalTokens).toBeLessThan(bench.chaos.totalTokens);
    expect(bench.delta.tokenReductionPct).toBeGreaterThan(50);

    expect(() => JSON.stringify(bench)).not.toThrow();
    expect(bench.chaos.events?.length).toBeGreaterThan(0);
    expect(bench.healed.events?.length).toBeGreaterThan(0);
    await Sentry.flush(1000);
    expect(capturedTransactions.length).toBeGreaterThanOrEqual(2);

    const allSpans = capturedTransactions.flatMap((t) => t.spans ?? []);
    const ops = new Set(allSpans.map((s) => s.op));
    expect(ops.has('gen_ai.invoke_agent')).toBe(true);
    expect(ops.has('gen_ai.chat')).toBe(true);
    expect(ops.has('gen_ai.execute_tool')).toBe(true);

    const chatSpan = allSpans.find((s) => s.op === 'gen_ai.chat');
    expect(chatSpan?.data?.['gen_ai.conversation.id']).toBeTruthy();
    expect(Number(chatSpan?.data?.['gen_ai.usage.input_tokens'])).toBeGreaterThan(0);
  });

  it('Healed mode resolves worker-oom and auth-skew with zero broken tool calls', async () => {
    const oom = await runSwarmIncident({ incidentId: 'worker-oom', mode: 'healed', providerMode: 'simulated' });
    const skew = await runSwarmIncident({ incidentId: 'auth-skew', mode: 'healed', providerMode: 'simulated' });
    expect(oom.resolved).toBe(true);
    expect(oom.brokenToolCalls).toBe(0);
    expect(skew.resolved).toBe(true);
    expect(skew.brokenToolCalls).toBe(0);
  });
});
