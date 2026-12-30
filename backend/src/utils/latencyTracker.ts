import { logger } from '../config/logger.js';

export interface LatencyStats {
  count: number;
  errorCount: number;
  errorRatePercent: number;
  avgMs: number;
  minMs: number;
  maxMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

export interface RouteLatencySnapshot extends LatencyStats {
  route: string;
}

export interface LatencyMetricsSnapshot {
  windowSize: number;
  slowThresholdMs: number;
  p95AlertThresholdMs: number;
  global: LatencyStats;
  p95AlertActive: boolean;
  topSlowRoutes: RouteLatencySnapshot[];
  updatedAt: string;
}

const GLOBAL_WINDOW_SIZE = 1000;
const ROUTE_WINDOW_SIZE = 200;
const MAX_TRACKED_ROUTES = 100;
const SLOW_THRESHOLD_MS = Math.max(200, Number(process.env.SLOW_API_THRESHOLD_MS || 1500));
const P95_ALERT_THRESHOLD_MS = Math.max(100, Number(process.env.P95_ALERT_THRESHOLD_MS || 1000));

class RingBuffer {
  private readonly buffer: number[] = [];
  private writeIndex = 0;
  private filled = false;
  public totalCount = 0;
  public errorCount = 0;

  constructor(private readonly capacity: number) {}

  public push(valueMs: number, isError: boolean): void {
    this.totalCount++;
    if (isError) this.errorCount++;
    if (!this.filled) {
      this.buffer.push(valueMs);
      if (this.buffer.length >= this.capacity) {
        this.filled = true;
      }
    } else {
      this.buffer[this.writeIndex] = valueMs;
      this.writeIndex = (this.writeIndex + 1) % this.capacity;
    }
  }

  public computeStats(): LatencyStats {
    const n = this.buffer.length;
    if (n === 0) {
      return {
        count: 0,
        errorCount: 0,
        errorRatePercent: 0,
        avgMs: 0,
        minMs: 0,
        maxMs: 0,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0
      };
    }

    const sorted = [...this.buffer].sort((a, b) => a - b);
    let sum = 0;
    for (const v of sorted) sum += v;

    const percentile = (p: number): number => {
      const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
      return Math.round(sorted[idx] * 100) / 100;
    };

    const errorRate = this.totalCount > 0 ? Math.round((this.errorCount / this.totalCount) * 10000) / 100 : 0;

    return {
      count: this.totalCount,
      errorCount: this.errorCount,
      errorRatePercent: errorRate,
      avgMs: Math.round((sum / n) * 100) / 100,
      minMs: Math.round(sorted[0] * 100) / 100,
      maxMs: Math.round(sorted[n - 1] * 100) / 100,
      p50Ms: percentile(50),
      p95Ms: percentile(95),
      p99Ms: percentile(99)
    };
  }
}

/**
 * Normalizes dynamic URL path segments (ObjectIds, UUIDs, numeric IDs) so latency
 * metrics aggregate cleanly per route instead of exploding cardinality.
 */
export const normalizeRouteKey = (method: string, rawPath: string): string => {
  const pathOnly = rawPath.split('?')[0] || '/';
  const normalized = pathOnly
    .replace(/[a-f0-9]{24}/gi, ':id')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':uuid')
    .replace(/\/\d+(?=\/|$)/g, '/:num');
  return `${method.toUpperCase()} ${normalized.slice(0, 120)}`;
};

const globalRing = new RingBuffer(GLOBAL_WINDOW_SIZE);
const routeRings = new Map<string, RingBuffer>();
let lastP95AlertAt = 0;

/**
 * Records a completed HTTP request duration into the bounded sliding window.
 */
export const recordApiLatency = (
  method: string,
  rawPath: string,
  statusCode: number,
  durationMs: number,
  context?: { requestId?: string; traceId?: string }
): void => {
  const safeDuration = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const isError = statusCode >= 500;
  const routeKey = normalizeRouteKey(method, rawPath);

  globalRing.push(safeDuration, isError);

  let ring = routeRings.get(routeKey);
  if (!ring) {
    if (routeRings.size >= MAX_TRACKED_ROUTES) {
      const oldestKey = routeRings.keys().next().value;
      if (oldestKey) routeRings.delete(oldestKey);
    }
    ring = new RingBuffer(ROUTE_WINDOW_SIZE);
    routeRings.set(routeKey, ring);
  }
  ring.push(safeDuration, isError);

  if (safeDuration >= SLOW_THRESHOLD_MS) {
    logger.warn(
      {
        route: routeKey,
        statusCode,
        durationMs: safeDuration,
        thresholdMs: SLOW_THRESHOLD_MS,
        requestId: context?.requestId,
        traceId: context?.traceId
      },
      `[Latency] Slow API request detected: ${routeKey} took ${safeDuration}ms`
    );
  }

  // Throttle rolling p95 breach alert logs to at most once every 60 seconds
  if (globalRing.totalCount >= 20 && Date.now() - lastP95AlertAt > 60_000) {
    const stats = globalRing.computeStats();
    if (stats.p95Ms >= P95_ALERT_THRESHOLD_MS) {
      lastP95AlertAt = Date.now();
      logger.warn(
        {
          p95Ms: stats.p95Ms,
          p99Ms: stats.p99Ms,
          thresholdMs: P95_ALERT_THRESHOLD_MS,
          sampleCount: stats.count
        },
        `[Latency ALERT] Global p95 latency (${stats.p95Ms}ms) exceeded threshold (${P95_ALERT_THRESHOLD_MS}ms)`
      );
    }
  }
};

/**
 * Returns live global + top slow route latency percentile metrics (p50, p95, p99).
 */
export const getLatencyMetricsSnapshot = (topN = 10): LatencyMetricsSnapshot => {
  const globalStats = globalRing.computeStats();
  const routes: RouteLatencySnapshot[] = Array.from(routeRings.entries())
    .map(([route, ring]) => ({ route, ...ring.computeStats() }))
    .sort((a, b) => b.p95Ms - a.p95Ms)
    .slice(0, topN);

  return {
    windowSize: GLOBAL_WINDOW_SIZE,
    slowThresholdMs: SLOW_THRESHOLD_MS,
    p95AlertThresholdMs: P95_ALERT_THRESHOLD_MS,
    global: globalStats,
    p95AlertActive: globalStats.count >= 20 && globalStats.p95Ms >= P95_ALERT_THRESHOLD_MS,
    topSlowRoutes: routes,
    updatedAt: new Date().toISOString()
  };
};

export const resetLatencyMetrics = (): void => {
  routeRings.clear();
  lastP95AlertAt = 0;
};
