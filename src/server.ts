import './instrument.js';
import { createApp } from './app.js';
import { getSentryStatus } from './telemetry.js';

const app = createApp();
const port = Number(process.env.PORT || 4010);

app.listen(port, () => {
  const sentry = getSentryStatus();
  console.log(`AEGIS-9 War Room running at http://localhost:${port}`);
  console.log(
    `Sentry Agent Tracing: ${sentry.enabled ? 'ENABLED (' + sentry.dsnMasked + ')' : 'LOCAL MIRROR ONLY (set SENTRY_DSN in .env or UI)'}`,
  );
});
