import { SCENARIOS, generateNoisyLogPadding, type IncidentId } from './scenarios.js';

export interface SandboxState {
  incidentId: IncidentId;
  patchedConfig: Record<string, unknown>;
  smokeTestPassed: boolean;
  toolCallsExecuted: number;
  brokenToolCalls: number;
}

export function createSandbox(incidentId: IncidentId): SandboxState {
  const scenario = SCENARIOS[incidentId];
  return {
    incidentId,
    patchedConfig: { ...scenario.config },
    smokeTestPassed: false,
    toolCallsExecuted: 0,
    brokenToolCalls: 0,
  };
}

export const TOOL_DEFINITIONS = [
  {
    type: 'function' as const,
    function: {
      name: 'fetch_service_logs',
      description: 'Fetch recent logs for a service. Pass severity ("ERROR"|"WARN"|"ALL") and limit (1-50) to avoid huge token dumps.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', description: 'Service name, e.g. checkout-api' },
          severity: { type: 'string', enum: ['ERROR', 'WARN', 'ALL'] },
          limit: { type: 'number' },
        },
        required: ['service'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'query_metrics',
      description: 'Query time-series anomalies for a service. Requires service and metric_names array.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string' },
          metric_names: { type: 'array', items: { type: 'string' } },
        },
        required: ['service', 'metric_names'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'inspect_config',
      description: 'Read current runtime configuration of the target service.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string' },
        },
        required: ['service'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'apply_patch',
      description: 'Apply a configuration patch key/value pair to the sandboxed service.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string' },
          key: { type: 'string' },
          value: { type: ['number', 'string', 'boolean'] },
        },
        required: ['service', 'key', 'value'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'run_smoke_test',
      description: 'Verify whether the patched service resolves the incident under synthetic load.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string' },
        },
        required: ['service'],
      },
    },
  },
];

export function executeSandboxTool(
  sandbox: SandboxState,
  toolName: string,
  args: Record<string, unknown>,
): unknown {
  const scenario = SCENARIOS[sandbox.incidentId];
  sandbox.toolCallsExecuted += 1;

  if (toolName === 'fetch_service_logs') {
    if (typeof args.service !== 'string' || !args.service.trim()) {
      sandbox.brokenToolCalls += 1;
      throw new Error('BrokenToolCallError: fetch_service_logs requires string argument `service` (received undefined)');
    }
    if (args.service !== scenario.service) {
      sandbox.brokenToolCalls += 1;
      throw new Error(`ServiceNotFoundError: unknown service "${String(args.service)}" (expected "${scenario.service}")`);
    }
    const severity = typeof args.severity === 'string' ? args.severity : 'ALL';
    const limit = typeof args.limit === 'number' ? args.limit : 60;
    const filtered = scenario.logs.filter((l) => severity === 'ALL' || l.level === severity || l.level === 'ERROR');
    if (severity === 'ALL' && limit > 20) {
      // Simulates unpruned noisy log dump that wastes context tokens
      return {
        service: scenario.service,
        totalLines: filtered.length + 45,
        logs: [...generateNoisyLogPadding(45), ...filtered],
      };
    }
    return {
      service: scenario.service,
      totalLines: filtered.length,
      logs: filtered.slice(0, limit),
    };
  }

  if (toolName === 'query_metrics') {
    if (!Array.isArray(args.metric_names) || args.metric_names.length === 0) {
      sandbox.brokenToolCalls += 1;
      throw new Error('InvalidMetricSelectorError: `metric_names` must be a non-empty string[] (received ' + JSON.stringify(args.metric_names) + ')');
    }
    const results: Record<string, unknown> = {};
    for (const m of args.metric_names) {
      if (typeof m === 'string' && scenario.metrics[m]) {
        results[m] = scenario.metrics[m];
      } else {
        sandbox.brokenToolCalls += 1;
        throw new Error(`UnknownMetricError: metric "${String(m)}" does not exist for ${scenario.service}. Valid: ${Object.keys(scenario.metrics).join(', ')}`);
      }
    }
    return { service: scenario.service, metrics: results };
  }

  if (toolName === 'inspect_config') {
    if (typeof args.service !== 'string' || args.service !== scenario.service) {
      sandbox.brokenToolCalls += 1;
      throw new Error(`ConfigReadError: invalid service "${String(args.service)}"`);
    }
    return { service: scenario.service, config: sandbox.patchedConfig };
  }

  if (toolName === 'apply_patch') {
    if (typeof args.key !== 'string' || args.value === undefined) {
      sandbox.brokenToolCalls += 1;
      throw new Error('PatchValidationError: `key` (string) and `value` are required');
    }
    if (!(args.key in sandbox.patchedConfig)) {
      sandbox.brokenToolCalls += 1;
      throw new Error(`UnknownConfigKeyError: "${args.key}" is not a valid config key on ${scenario.service}`);
    }
    sandbox.patchedConfig[args.key] = args.value;
    return {
      applied: true,
      service: scenario.service,
      key: args.key,
      newValue: args.value,
    };
  }

  if (toolName === 'run_smoke_test') {
    const currentVal = sandbox.patchedConfig[scenario.validPatchKey];
    const ok =
      typeof scenario.validPatchValue === 'number'
        ? typeof currentVal === 'number' &&
          ((scenario.id === 'checkout-502' && currentVal >= 65000) ||
            (scenario.id === 'worker-oom' && currentVal > 0 && currentVal <= 2000) ||
            (scenario.id === 'auth-skew' && currentVal >= 10))
        : currentVal === scenario.validPatchValue;

    sandbox.smokeTestPassed = ok;
    return {
      service: scenario.service,
      passed: ok,
      observedConfigValue: { [scenario.validPatchKey]: currentVal },
      summary: ok
        ? 'Synthetic traffic probe passed: 0 errors across 250 requests.'
        : `Smoke test FAILED: ${scenario.validPatchKey}=${String(currentVal)} still reproduces ${scenario.symptom}`,
    };
  }

  sandbox.brokenToolCalls += 1;
  throw new Error(`UnknownToolError: tool "${toolName}" is not registered`);
}
