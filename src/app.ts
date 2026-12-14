import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SCENARIOS, type IncidentId } from './scenarios.js';
import { runAbBenchmark, runSwarmIncident, type ProviderMode, type SwarmMode } from './swarm.js';
import { getSentryStatus, initSentry, telemetryBus, type TelemetryEvent } from './telemetry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '../public');
const envPath = path.resolve(__dirname, '../.env');

function isIncidentId(val: unknown): val is IncidentId {
  return typeof val === 'string' && val in SCENARIOS;
}

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.use(express.static(publicDir));

  const recentEvents: TelemetryEvent[] = [];
  telemetryBus.on('event', (evt: TelemetryEvent) => {
    recentEvents.push(evt);
    if (recentEvents.length > 200) recentEvents.shift();
  });

  app.get('/api/status', (_req, res) => {
    res.json({
      ok: true,
      sentry: getSentryStatus(),
      llm: {
        baseUrl: process.env.LLM_BASE_URL || 'http://localhost:3002/v1',
        model: process.env.LLM_MODEL || 'auto',
        hasApiKey: Boolean((process.env.LLM_API_KEY || '').trim()),
      },
    });
  });

  app.get('/api/scenarios', (_req, res) => {
    res.json(Object.values(SCENARIOS));
  });

  app.post('/api/config', (req, res) => {
    const { sentryDsn, llmBaseUrl, llmApiKey, llmModel } = req.body ?? {};
    if (typeof llmBaseUrl === 'string' && llmBaseUrl.trim()) {
      process.env.LLM_BASE_URL = llmBaseUrl.trim();
    }
    if (typeof llmApiKey === 'string') {
      process.env.LLM_API_KEY = llmApiKey.trim();
    }
    if (typeof llmModel === 'string' && llmModel.trim()) {
      process.env.LLM_MODEL = llmModel.trim();
    }
    let sentryResult = getSentryStatus();
    if (typeof sentryDsn === 'string' && sentryDsn.trim()) {
      process.env.SENTRY_DSN = sentryDsn.trim();
      const init = initSentry(sentryDsn.trim());
      sentryResult = { ...init, initialized: init.enabled };
    }

    // Persist locally when filesystem is writable (skip gracefully on read-only serverless fs)
    try {
      const lines = [
        `SENTRY_DSN=${process.env.SENTRY_DSN || ''}`,
        `SENTRY_ENVIRONMENT=${process.env.SENTRY_ENVIRONMENT || 'development'}`,
        `SENTRY_RELEASE=${process.env.SENTRY_RELEASE || 'aegis-9@1.0.0'}`,
        `LLM_BASE_URL=${process.env.LLM_BASE_URL || 'http://localhost:3002/v1'}`,
        `LLM_API_KEY=${process.env.LLM_API_KEY || ''}`,
        `LLM_MODEL=${process.env.LLM_MODEL || 'auto'}`,
        `PORT=${process.env.PORT || '4010'}`,
      ];
      fs.writeFileSync(envPath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Read-only serverless runtime
    }

    res.json({
      ok: true,
      sentry: sentryResult,
      llm: {
        baseUrl: process.env.LLM_BASE_URL,
        model: process.env.LLM_MODEL,
        hasApiKey: Boolean((process.env.LLM_API_KEY || '').trim()),
      },
    });
  });

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    for (const evt of recentEvents.slice(-30)) {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    }

    const onEvent = (evt: TelemetryEvent) => {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    };
    telemetryBus.on('event', onEvent);

    req.on('close', () => {
      telemetryBus.off('event', onEvent);
    });
  });

  app.post('/api/run', async (req, res) => {
    const { incidentId, mode, providerMode, conversationId } = req.body ?? {};
    if (!isIncidentId(incidentId)) {
      res.status(400).json({ error: 'Invalid incidentId' });
      return;
    }
    const safeMode: SwarmMode = mode === 'chaos' || mode === 'healed' ? mode : 'chaos';
    const safeProvider: ProviderMode =
      providerMode === 'live' || providerMode === 'simulated' ? providerMode : 'auto';

    try {
      const result = await runSwarmIncident({
        incidentId,
        mode: safeMode,
        providerMode: safeProvider,
        conversationId: typeof conversationId === 'string' ? conversationId : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/benchmark', async (req, res) => {
    const { incidentId, providerMode } = req.body ?? {};
    if (!isIncidentId(incidentId)) {
      res.status(400).json({ error: 'Invalid incidentId' });
      return;
    }
    const safeProvider: ProviderMode =
      providerMode === 'live' || providerMode === 'simulated' ? providerMode : 'auto';

    try {
      const result = await runAbBenchmark({ incidentId, providerMode: safeProvider });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return app;
}

const app = createApp();
export default app;
