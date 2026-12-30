import { logger } from '../config/logger.js';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  /** Human-readable name used in logs and health metrics */
  name: string;
  /** Number of consecutive failures required to open the circuit (default: 5) */
  failureThreshold?: number;
  /** Milliseconds to stay OPEN before allowing probe requests (default: 30000) */
  resetTimeoutMs?: number;
  /** Number of consecutive successes required in HALF_OPEN to close again (default: 2) */
  successThreshold?: number;
  /** Optional per-call timeout in milliseconds (default: 0 = disabled) */
  operationTimeoutMs?: number;
  /** Return false to ignore errors that shouldn't trip the breaker (e.g. 4xx validation errors) */
  isFailure?: (err: unknown) => boolean;
}

export interface CircuitBreakerSnapshot {
  name: string;
  state: CircuitState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalCalls: number;
  totalFailures: number;
  totalRejected: number;
  openedAt: string | null;
  lastError: string | null;
  lastTransitionAt: string;
}

export class CircuitOpenError extends Error {
  public readonly breakerName: string;
  public readonly retryAfterMs: number;

  constructor(breakerName: string, retryAfterMs: number) {
    super(`Circuit breaker "${breakerName}" is OPEN. Retry in ${Math.ceil(retryAfterMs / 1000)}s.`);
    this.name = 'CircuitOpenError';
    this.breakerName = breakerName;
    this.retryAfterMs = retryAfterMs;
  }
}

export class CircuitBreaker {
  public readonly name: string;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly successThreshold: number;
  private readonly operationTimeoutMs: number;
  private readonly isFailure: (err: unknown) => boolean;

  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private totalCalls = 0;
  private totalFailures = 0;
  private totalRejected = 0;
  private openedAtMs: number | null = null;
  private halfOpenProbeInFlight = false;
  private lastError: string | null = null;
  private lastTransitionAt = new Date().toISOString();

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 5);
    this.resetTimeoutMs = Math.max(1000, options.resetTimeoutMs ?? 30_000);
    this.successThreshold = Math.max(1, options.successThreshold ?? 2);
    this.operationTimeoutMs = Math.max(0, options.operationTimeoutMs ?? 0);
    this.isFailure = options.isFailure ?? (() => true);
  }

  private transition(next: CircuitState, reason: string): void {
    if (this.state === next) return;
    const prev = this.state;
    this.state = next;
    this.lastTransitionAt = new Date().toISOString();
    if (next === 'OPEN') {
      this.openedAtMs = Date.now();
      this.consecutiveSuccesses = 0;
    } else if (next === 'CLOSED') {
      this.openedAtMs = null;
      this.consecutiveFailures = 0;
      this.consecutiveSuccesses = 0;
    }
    logger.warn(
      { breaker: this.name, from: prev, to: next, reason, consecutiveFailures: this.consecutiveFailures },
      `[CircuitBreaker] ${this.name}: ${prev} -> ${next} (${reason})`
    );
  }

  private evaluateStateBeforeCall(): void {
    if (this.state !== 'OPEN') return;
    const elapsed = Date.now() - (this.openedAtMs ?? 0);
    if (elapsed >= this.resetTimeoutMs) {
      this.transition('HALF_OPEN', 'reset_timeout_elapsed');
      return;
    }
    const retryAfterMs = Math.max(0, this.resetTimeoutMs - elapsed);
    this.totalRejected++;
    throw new CircuitOpenError(this.name, retryAfterMs);
  }

  private runWithTimeout<T>(fn: () => Promise<T>): Promise<T> {
    if (this.operationTimeoutMs <= 0) return fn();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Operation timed out after ${this.operationTimeoutMs}ms in circuit "${this.name}"`));
      }, this.operationTimeoutMs);
    });
    return Promise.race([fn(), timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  public async execute<T>(fn: () => Promise<T>): Promise<T> {
    this.totalCalls++;
    this.evaluateStateBeforeCall();

    const isHalfOpenProbe = this.state === 'HALF_OPEN';
    if (isHalfOpenProbe) {
      if (this.halfOpenProbeInFlight) {
        this.totalRejected++;
        throw new CircuitOpenError(this.name, 1000);
      }
      this.halfOpenProbeInFlight = true;
    }

    try {
      const result = await this.runWithTimeout(fn);
      this.onSuccess();
      return result;
    } catch (err) {
      if (this.isFailure(err)) {
        this.onFailure(err);
      }
      throw err;
    } finally {
      if (isHalfOpenProbe) {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  private onSuccess(): void {
    this.lastError = null;
    if (this.state === 'HALF_OPEN') {
      this.consecutiveSuccesses++;
      if (this.consecutiveSuccesses >= this.successThreshold) {
        this.transition('CLOSED', 'half_open_probes_succeeded');
      }
    } else if (this.state === 'CLOSED') {
      this.consecutiveFailures = 0;
    }
  }

  private onFailure(err: unknown): void {
    this.totalFailures++;
    this.consecutiveFailures++;
    this.consecutiveSuccesses = 0;
    this.lastError = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);

    if (this.state === 'HALF_OPEN') {
      this.transition('OPEN', 'half_open_probe_failed');
      return;
    }
    if (this.state === 'CLOSED' && this.consecutiveFailures >= this.failureThreshold) {
      this.transition('OPEN', `failure_threshold_reached_${this.failureThreshold}`);
    }
  }

  public recordSuccess(): void {
    this.totalCalls++;
    this.onSuccess();
  }

  public recordFailure(err: unknown): void {
    this.totalCalls++;
    if (this.isFailure(err)) {
      this.onFailure(err);
    }
  }

  public getState(): CircuitState {
    if (this.state === 'OPEN' && this.openedAtMs !== null && Date.now() - this.openedAtMs >= this.resetTimeoutMs) {
      return 'HALF_OPEN';
    }
    return this.state;
  }

  public getSnapshot(): CircuitBreakerSnapshot {
    return {
      name: this.name,
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      totalCalls: this.totalCalls,
      totalFailures: this.totalFailures,
      totalRejected: this.totalRejected,
      openedAt: this.openedAtMs ? new Date(this.openedAtMs).toISOString() : null,
      lastError: this.lastError,
      lastTransitionAt: this.lastTransitionAt
    };
  }

  public reset(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.openedAtMs = null;
    this.halfOpenProbeInFlight = false;
    this.lastError = null;
    this.lastTransitionAt = new Date().toISOString();
  }
}

const breakerRegistry = new Map<string, CircuitBreaker>();

/**
 * Retrieves an existing circuit breaker by name or registers a new one.
 */
export const getCircuitBreaker = (options: CircuitBreakerOptions): CircuitBreaker => {
  const existing = breakerRegistry.get(options.name);
  if (existing) return existing;
  const breaker = new CircuitBreaker(options);
  breakerRegistry.set(options.name, breaker);
  return breaker;
};

/**
 * Returns live status snapshots for all registered circuit breakers (used in /health/metrics).
 */
export const getAllCircuitBreakerSnapshots = (): CircuitBreakerSnapshot[] => {
  return Array.from(breakerRegistry.values()).map((b) => b.getSnapshot());
};
