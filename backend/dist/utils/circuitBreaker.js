import { logger } from '../config/logger.js';
export class CircuitOpenError extends Error {
    breakerName;
    retryAfterMs;
    constructor(breakerName, retryAfterMs) {
        super(`Circuit breaker "${breakerName}" is OPEN. Retry in ${Math.ceil(retryAfterMs / 1000)}s.`);
        this.name = 'CircuitOpenError';
        this.breakerName = breakerName;
        this.retryAfterMs = retryAfterMs;
    }
}
export class CircuitBreaker {
    name;
    failureThreshold;
    resetTimeoutMs;
    successThreshold;
    operationTimeoutMs;
    isFailure;
    state = 'CLOSED';
    consecutiveFailures = 0;
    consecutiveSuccesses = 0;
    totalCalls = 0;
    totalFailures = 0;
    totalRejected = 0;
    openedAtMs = null;
    halfOpenProbeInFlight = false;
    lastError = null;
    lastTransitionAt = new Date().toISOString();
    constructor(options) {
        this.name = options.name;
        this.failureThreshold = Math.max(1, options.failureThreshold ?? 5);
        this.resetTimeoutMs = Math.max(1000, options.resetTimeoutMs ?? 30_000);
        this.successThreshold = Math.max(1, options.successThreshold ?? 2);
        this.operationTimeoutMs = Math.max(0, options.operationTimeoutMs ?? 0);
        this.isFailure = options.isFailure ?? (() => true);
    }
    transition(next, reason) {
        if (this.state === next)
            return;
        const prev = this.state;
        this.state = next;
        this.lastTransitionAt = new Date().toISOString();
        if (next === 'OPEN') {
            this.openedAtMs = Date.now();
            this.consecutiveSuccesses = 0;
        }
        else if (next === 'CLOSED') {
            this.openedAtMs = null;
            this.consecutiveFailures = 0;
            this.consecutiveSuccesses = 0;
        }
        logger.warn({ breaker: this.name, from: prev, to: next, reason, consecutiveFailures: this.consecutiveFailures }, `[CircuitBreaker] ${this.name}: ${prev} -> ${next} (${reason})`);
    }
    evaluateStateBeforeCall() {
        if (this.state !== 'OPEN')
            return;
        const elapsed = Date.now() - (this.openedAtMs ?? 0);
        if (elapsed >= this.resetTimeoutMs) {
            this.transition('HALF_OPEN', 'reset_timeout_elapsed');
            return;
        }
        const retryAfterMs = Math.max(0, this.resetTimeoutMs - elapsed);
        this.totalRejected++;
        throw new CircuitOpenError(this.name, retryAfterMs);
    }
    runWithTimeout(fn) {
        if (this.operationTimeoutMs <= 0)
            return fn();
        let timer = null;
        const timeoutPromise = new Promise((_resolve, reject) => {
            timer = setTimeout(() => {
                reject(new Error(`Operation timed out after ${this.operationTimeoutMs}ms in circuit "${this.name}"`));
            }, this.operationTimeoutMs);
        });
        return Promise.race([fn(), timeoutPromise]).finally(() => {
            if (timer)
                clearTimeout(timer);
        });
    }
    async execute(fn) {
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
        }
        catch (err) {
            if (this.isFailure(err)) {
                this.onFailure(err);
            }
            throw err;
        }
        finally {
            if (isHalfOpenProbe) {
                this.halfOpenProbeInFlight = false;
            }
        }
    }
    onSuccess() {
        this.lastError = null;
        if (this.state === 'HALF_OPEN') {
            this.consecutiveSuccesses++;
            if (this.consecutiveSuccesses >= this.successThreshold) {
                this.transition('CLOSED', 'half_open_probes_succeeded');
            }
        }
        else if (this.state === 'CLOSED') {
            this.consecutiveFailures = 0;
        }
    }
    onFailure(err) {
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
    recordSuccess() {
        this.totalCalls++;
        this.onSuccess();
    }
    recordFailure(err) {
        this.totalCalls++;
        if (this.isFailure(err)) {
            this.onFailure(err);
        }
    }
    getState() {
        if (this.state === 'OPEN' && this.openedAtMs !== null && Date.now() - this.openedAtMs >= this.resetTimeoutMs) {
            return 'HALF_OPEN';
        }
        return this.state;
    }
    getSnapshot() {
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
    reset() {
        this.state = 'CLOSED';
        this.consecutiveFailures = 0;
        this.consecutiveSuccesses = 0;
        this.openedAtMs = null;
        this.halfOpenProbeInFlight = false;
        this.lastError = null;
        this.lastTransitionAt = new Date().toISOString();
    }
}
const breakerRegistry = new Map();
/**
 * Retrieves an existing circuit breaker by name or registers a new one.
 */
export const getCircuitBreaker = (options) => {
    const existing = breakerRegistry.get(options.name);
    if (existing)
        return existing;
    const breaker = new CircuitBreaker(options);
    breakerRegistry.set(options.name, breaker);
    return breaker;
};
/**
 * Returns live status snapshots for all registered circuit breakers (used in /health/metrics).
 */
export const getAllCircuitBreakerSnapshots = () => {
    return Array.from(breakerRegistry.values()).map((b) => b.getSnapshot());
};
