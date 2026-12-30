import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { CircuitBreaker, CircuitOpenError } from '../src/utils/circuitBreaker.js';
import { idempotencyMiddleware } from '../src/middlewares/idempotencyMiddleware.js';
import { tracingMiddleware, parseTraceparent } from '../src/middlewares/tracingMiddleware.js';
import { recordApiLatency, getLatencyMetricsSnapshot, normalizeRouteKey } from '../src/utils/latencyTracker.js';
import { jobQueue } from '../src/services/jobQueue.js';

const startTempServer = async (app: express.Express) => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
};

test('CircuitBreaker opens after threshold failures and recovers via HALF_OPEN', async () => {
  const breaker = new CircuitBreaker({
    name: 'test-upstream',
    failureThreshold: 2,
    resetTimeoutMs: 1050,
    successThreshold: 1
  });

  await assert.rejects(() => breaker.execute(async () => { throw new Error('boom-1'); }));
  assert.equal(breaker.getState(), 'CLOSED');

  await assert.rejects(() => breaker.execute(async () => { throw new Error('boom-2'); }));
  assert.equal(breaker.getState(), 'OPEN');

  await assert.rejects(
    () => breaker.execute(async () => 'should-not-run'),
    (err: unknown) => err instanceof CircuitOpenError
  );

  // Wait for resetTimeoutMs to transition to HALF_OPEN
  await new Promise((r) => setTimeout(r, 1100));
  const recovered = await breaker.execute(async () => 'ok');
  assert.equal(recovered, 'ok');
  assert.equal(breaker.getState(), 'CLOSED');
});

test('idempotencyMiddleware replays duplicate responses and rejects payload mismatch', async () => {
  const app = express();
  app.use(express.json());
  let execCount = 0;

  app.post(
    '/pay',
    idempotencyMiddleware({ namespace: 'test-pay', ttlSeconds: 60 }),
    (req, res) => {
      execCount++;
      res.status(201).json({ success: true, execCount, amount: req.body.amount });
    }
  );

  const srv = await startTempServer(app);
  try {
    const key = 'idem-test-key-0001';
    const r1 = await fetch(`${srv.baseUrl}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ amount: 500 })
    });
    assert.equal(r1.status, 201);
    assert.equal(r1.headers.get('x-idempotency-replay'), null);
    const b1 = await r1.json();
    assert.equal(b1.execCount, 1);

    // Exact retry -> replayed response, handler NOT executed again
    const r2 = await fetch(`${srv.baseUrl}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ amount: 500 })
    });
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get('x-idempotency-replay'), 'true');
    const b2 = await r2.json();
    assert.equal(b2.execCount, 1);
    assert.equal(execCount, 1);

    // Same key, different body -> 422
    const r3 = await fetch(`${srv.baseUrl}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ amount: 999 })
    });
    assert.equal(r3.status, 422);
  } finally {
    await srv.close();
  }
});

test('tracingMiddleware propagates valid W3C traceparent and generates one when missing', async () => {
  const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const incomingParentSpanId = '00f067aa0ba902b7';
  const parsed = parseTraceparent(`00-${incomingTraceId}-${incomingParentSpanId}-01`);
  assert.ok(parsed);
  assert.equal(parsed.traceId, incomingTraceId);

  const app = express();
  app.use(tracingMiddleware);
  app.get('/ping', (req, res) => {
    res.json({ traceId: req.traceId, spanId: req.spanId });
  });

  const srv = await startTempServer(app);
  try {
    const r1 = await fetch(`${srv.baseUrl}/ping`, {
      headers: { traceparent: `00-${incomingTraceId}-${incomingParentSpanId}-01` }
    });
    assert.equal(r1.headers.get('x-trace-id'), incomingTraceId);
    const tp = r1.headers.get('traceparent') || '';
    assert.match(tp, new RegExp(`^00-${incomingTraceId}-[0-9a-f]{16}-01$`));

    const r2 = await fetch(`${srv.baseUrl}/ping`);
    assert.match(r2.headers.get('x-trace-id') || '', /^[0-9a-f]{32}$/);
  } finally {
    await srv.close();
  }
});

test('latencyTracker normalizes dynamic routes and computes accurate p95', () => {
  assert.equal(
    normalizeRouteKey('GET', '/api/v1/courses/507f1f77bcf86cd799439011?tab=syllabus'),
    'GET /api/v1/courses/:id'
  );

  for (let i = 1; i <= 100; i++) {
    recordApiLatency('GET', '/api/v1/test-latency/507f1f77bcf86cd799439011', 200, i * 2);
  }
  const snap = getLatencyMetricsSnapshot(20);
  const route = snap.topSlowRoutes.find((r) => r.route === 'GET /api/v1/test-latency/:id');
  assert.ok(route);
  assert.equal(route.p95Ms, 190);
  assert.equal(route.p50Ms, 100);
});

test('jobQueue enqueues and executes background work cleanly', async () => {
  let received: string | null = null;
  jobQueue.register('test.echo', async (payload: { value: string }) => {
    received = payload.value;
  });
  jobQueue.start();
  try {
    await jobQueue.enqueue('test.echo', { value: 'dk-academy-ok' });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received, 'dk-academy-ok');
    const stats = await jobQueue.getStats();
    assert.ok(stats.totals.completed >= 1);
  } finally {
    await jobQueue.stop();
  }
});
