export type IncidentId = 'checkout-502' | 'worker-oom' | 'auth-skew';

export interface IncidentScenario {
  id: IncidentId;
  title: string;
  severity: 'SEV-1' | 'SEV-2';
  service: string;
  symptom: string;
  expectedRootCause: string;
  logs: Array<{ ts: string; level: 'INFO' | 'WARN' | 'ERROR'; msg: string }>;
  metrics: Record<string, { value: string; baseline: string; anomaly: boolean }>;
  config: Record<string, unknown>;
  validPatchKey: string;
  validPatchValue: unknown;
}

export const SCENARIOS: Record<IncidentId, IncidentScenario> = {
  'checkout-502': {
    id: 'checkout-502',
    title: 'Checkout Gateway 502 Reset Cascade',
    severity: 'SEV-1',
    service: 'checkout-api',
    symptom: '14.8% of POST /v1/checkout requests fail with HTTP 502 Bad Gateway after deploy #482.',
    expectedRootCause: 'keepAliveTimeout (5000ms) is shorter than upstream ALB idle timeout (60000ms), causing half-closed socket resets.',
    logs: [
      { ts: '23:01:02Z', level: 'INFO', msg: 'checkout-api booted with keepAliveTimeout=5000 headersTimeout=6000' },
      { ts: '23:01:15Z', level: 'WARN', msg: 'upstream ALB reused pooled socket #8812 after 12.4s idle' },
      { ts: '23:01:15Z', level: 'ERROR', msg: 'ECONNRESET on upstream socket write -> ALB returned 502 Bad Gateway (trace=8f91a)' },
      { ts: '23:01:18Z', level: 'ERROR', msg: 'Retry storm: client SDK retried 502 x4, saturating DB pool (active=98/100)' },
      { ts: '23:01:22Z', level: 'INFO', msg: 'Healthcheck GET /healthz succeeded in 2ms (false green: fresh socket)' },
    ],
    metrics: {
      'http.502.rate': { value: '14.8%', baseline: '0.02%', anomaly: true },
      'upstream.econnreset.per_min': { value: '412', baseline: '0', anomaly: true },
      'db.pool.utilization': { value: '98%', baseline: '24%', anomaly: true },
      'cpu.utilization': { value: '31%', baseline: '29%', anomaly: false },
    },
    config: {
      service: 'checkout-api',
      port: 8080,
      keepAliveTimeoutMs: 5000,
      headersTimeoutMs: 6000,
      albIdleTimeoutMs: 60000,
      dbPoolMax: 100,
    },
    validPatchKey: 'keepAliveTimeoutMs',
    validPatchValue: 75000,
  },
  'worker-oom': {
    id: 'worker-oom',
    title: 'Async Worker OOM & FD Exhaustion',
    severity: 'SEV-1',
    service: 'media-worker',
    symptom: 'Worker pods crash with JavaScript heap out of memory every 18 minutes under normal queue depth.',
    expectedRootCause: 'Unbounded responseCacheMaxEntries=0 (infinite) retains raw 4MB buffers per webhook job without TTL eviction.',
    logs: [
      { ts: '22:40:01Z', level: 'INFO', msg: 'media-worker started: heapLimit=2048MB responseCacheMaxEntries=0 (unbounded)' },
      { ts: '22:48:19Z', level: 'WARN', msg: 'GC pause 1,420ms; old-space heap at 1,790MB / 2,048MB' },
      { ts: '22:51:03Z', level: 'ERROR', msg: 'EMFILE: too many open files on temp buffer spill /tmp/job-9921.bin' },
      { ts: '22:58:11Z', level: 'ERROR', msg: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory' },
    ],
    metrics: {
      'process.heap_used_mb': { value: '1985 MB', baseline: '310 MB', anomaly: true },
      'gc.pause_p99_ms': { value: '1420 ms', baseline: '18 ms', anomaly: true },
      'cache.evictions_per_min': { value: '0', baseline: '120', anomaly: true },
      'queue.lag': { value: '340 jobs', baseline: '4 jobs', anomaly: true },
    },
    config: {
      service: 'media-worker',
      heapLimitMb: 2048,
      responseCacheMaxEntries: 0,
      responseCacheTtlMs: 300000,
      cleanupTempFilesOnError: true,
    },
    validPatchKey: 'responseCacheMaxEntries',
    validPatchValue: 500,
  },
  'auth-skew': {
    id: 'auth-skew',
    title: 'Multi-Region JWT Clock-Skew Rejection',
    severity: 'SEV-2',
    service: 'edge-auth',
    symptom: '32% of newly minted session tokens fail validation on eu-central nodes with TokenUsedBeforeIssued.',
    expectedRootCause: 'jwtClockToleranceSec=0 rejects tokens from us-east nodes with 4s NTP drift + stale jwksCacheTtlMs.',
    logs: [
      { ts: '21:14:04Z', level: 'WARN', msg: 'NTP offset check on eu-central-2: +3.8s ahead of us-east-1' },
      { ts: '21:14:07Z', level: 'ERROR', msg: 'JWT rejected: iat=1765641247 > now=1765641243 (jwtClockToleranceSec=0)' },
      { ts: '21:14:12Z', level: 'ERROR', msg: 'Client re-authenticated 6 times in loop -> 429 rate-limit triggered' },
    ],
    metrics: {
      'auth.jwt_iat_rejected': { value: '32.4%', baseline: '0%', anomaly: true },
      'ntp.max_drift_ms': { value: '3800 ms', baseline: '25 ms', anomaly: true },
      'auth.login_retries_per_min': { value: '910', baseline: '12', anomaly: true },
    },
    config: {
      service: 'edge-auth',
      jwtClockToleranceSec: 0,
      jwksCacheTtlMs: 300000,
      strictAudienceCheck: true,
    },
    validPatchKey: 'jwtClockToleranceSec',
    validPatchValue: 15,
  },
};

export function generateNoisyLogPadding(lines = 45): Array<{ ts: string; level: string; msg: string }> {
  const out: Array<{ ts: string; level: string; msg: string }> = [];
  for (let i = 0; i < lines; i++) {
    out.push({
      ts: `23:00:${String(i % 60).padStart(2, '0')}Z`,
      level: 'DEBUG',
      msg: `heartbeat_probe worker=${i % 6} queue_depth=0 mem_rss=${220 + (i % 9)}MB latency_p50=1.2ms request_id=req_noise_${1000 + i} headers={"accept":"*/*","user-agent":"kube-probe/1.31","x-forwarded-proto":"https"}`,
    });
  }
  return out;
}
