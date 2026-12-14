import { Redis } from 'ioredis';
import { env } from './env.js';
import { logger } from './logger.js';
let redisClient = null;
let isConnected = false;
let redisInitAttempted = false;
let lastHealthCheckAt = null;
let lastHealthLatencyMs = null;
let lastRedisError = null;
let lastPingTimestampMs = 0;
let cachedPingSnapshot = null;
const HEALTH_PING_CACHE_TTL_MS = 2000;
export const sanitizeRedisError = (err) => {
    const raw = err instanceof Error ? err.message : String(err || 'Unknown Redis error');
    return raw.replace(/rediss?:\/\/[^\s]+/gi, 'rediss://[REDACTED]').slice(0, 200);
};
const getRedisOptions = () => ({
    connectTimeout: 10000,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: true,
    retryStrategy(times) {
        // Exponential backoff with a cap of 3 seconds
        const delay = Math.min(times * 100, 3000);
        return delay;
    }
});
/**
 * Returns whether initRedis() has been invoked in this worker process.
 */
export const wasRedisInitAttempted = () => redisInitAttempted;
/**
 * Initializes and connects the singleton Redis client if REDIS_URL is configured.
 */
export const initRedis = async () => {
    redisInitAttempted = true;
    if (!env.REDIS_URL || env.REDIS_URL.trim() === '') {
        lastRedisError = 'REDIS_URL not configured';
        cachedPingSnapshot = null;
        logger.info('[Redis] REDIS_URL not configured. Running without Redis cache.');
        return null;
    }
    if (redisClient) {
        if (redisClient.status === 'wait' || redisClient.status === 'end' || redisClient.status === 'close') {
            try {
                await redisClient.connect();
            }
            catch (err) {
                lastRedisError = sanitizeRedisError(err);
                logger.warn({ err: lastRedisError }, '[Redis] Reconnection attempt warning');
            }
        }
        return redisClient;
    }
    try {
        redisClient = new Redis(env.REDIS_URL, getRedisOptions());
        redisClient.on('connect', () => {
            logger.info('[Redis] Connected to Redis cluster/instance.');
        });
        redisClient.on('ready', () => {
            isConnected = true;
            lastRedisError = null;
            cachedPingSnapshot = null;
            logger.info('[Redis] Redis client ready to accept commands.');
        });
        redisClient.on('error', (err) => {
            isConnected = false;
            lastRedisError = sanitizeRedisError(err);
            cachedPingSnapshot = null;
            logger.warn({ err: lastRedisError }, '[Redis] Connection warning');
        });
        redisClient.on('close', () => {
            isConnected = false;
            cachedPingSnapshot = null;
        });
        await redisClient.connect();
        return redisClient;
    }
    catch (error) {
        isConnected = false;
        lastRedisError = sanitizeRedisError(error);
        cachedPingSnapshot = null;
        logger.warn({ err: lastRedisError }, '[Redis] Failed to connect to Redis. Continuing in controlled fallback mode.');
        return null;
    }
};
/**
 * Creates a duplicate Redis client for Pub/Sub or independent channels (e.g. Socket.io adapter).
 */
export const createRedisClient = () => {
    if (!env.REDIS_URL || env.REDIS_URL.trim() === '') {
        return null;
    }
    return new Redis(env.REDIS_URL, getRedisOptions());
};
/**
 * Returns the active Redis client or null if disabled/offline.
 */
export const getRedisClient = () => {
    return redisClient;
};
/**
 * Checks whether Redis is connected and ready.
 */
export const isRedisReady = () => {
    return isConnected && redisClient !== null && redisClient.status === 'ready';
};
/**
 * Performs a lightweight bounded-timeout Redis PING for readiness and metrics endpoints.
 * Caches recent probe results briefly to avoid flooding Redis under frequent health polling.
 */
export const checkRedisHealth = async (options) => {
    const configured = Boolean(env.REDIS_URL && env.REDIS_URL.trim() !== '');
    if (!configured) {
        return {
            configured: false,
            status: 'not_configured',
            ready: false,
            latencyMs: null,
            error: 'REDIS_URL is not configured',
            lastCheckedAt: lastHealthCheckAt
        };
    }
    const readyNow = isRedisReady();
    if (!options?.force &&
        cachedPingSnapshot &&
        cachedPingSnapshot.ready === readyNow &&
        Date.now() - lastPingTimestampMs < HEALTH_PING_CACHE_TTL_MS) {
        return cachedPingSnapshot;
    }
    const client = redisClient;
    if (!client || !readyNow) {
        const snap = {
            configured: true,
            status: client?.status || 'disconnected',
            ready: false,
            latencyMs: null,
            error: lastRedisError || 'Redis client is disconnected',
            lastCheckedAt: lastHealthCheckAt
        };
        cachedPingSnapshot = snap;
        lastPingTimestampMs = Date.now();
        return snap;
    }
    const timeoutMs = Math.max(200, Math.min(5000, options?.timeoutMs ?? 1500));
    const start = Date.now();
    let timer = null;
    try {
        const pingPromise = client.ping();
        const timeoutPromise = new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Redis PING timed out after ${timeoutMs}ms`)), timeoutMs);
        });
        await Promise.race([pingPromise, timeoutPromise]);
        const latencyMs = Math.max(0, Date.now() - start);
        lastHealthLatencyMs = latencyMs;
        lastHealthCheckAt = new Date().toISOString();
        lastRedisError = null;
        lastPingTimestampMs = Date.now();
        const snap = {
            configured: true,
            status: 'connected',
            ready: true,
            latencyMs,
            error: null,
            lastCheckedAt: lastHealthCheckAt
        };
        cachedPingSnapshot = snap;
        return snap;
    }
    catch (err) {
        const errMsg = sanitizeRedisError(err);
        lastRedisError = errMsg;
        lastPingTimestampMs = Date.now();
        const snap = {
            configured: true,
            status: 'degraded',
            ready: false,
            latencyMs: null,
            error: errMsg,
            lastCheckedAt: lastHealthCheckAt
        };
        cachedPingSnapshot = snap;
        return snap;
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
};
export const getRedisHealthSummary = () => ({
    configured: Boolean(env.REDIS_URL && env.REDIS_URL.trim() !== ''),
    status: isRedisReady() ? 'connected' : redisClient?.status || 'disconnected',
    ready: isRedisReady(),
    latencyMs: lastHealthLatencyMs,
    error: isRedisReady() ? null : lastRedisError,
    lastCheckedAt: lastHealthCheckAt
});
/**
 * Gracefully disconnects the Redis client.
 */
export const disconnectRedis = async () => {
    cachedPingSnapshot = null;
    if (redisClient) {
        try {
            await redisClient.quit();
            logger.info('[Redis] Disconnected successfully.');
        }
        catch {
            redisClient.disconnect();
        }
        finally {
            redisClient = null;
            isConnected = false;
        }
    }
};
/**
 * Cache GET helper with JSON deserialization.
 */
export async function cacheGet(key) {
    if (!isRedisReady() || !redisClient)
        return null;
    try {
        const data = await redisClient.get(key);
        if (!data)
            return null;
        return JSON.parse(data);
    }
    catch (err) {
        logger.warn({ key, err: err?.message }, '[Redis Cache] GET error');
        return null;
    }
}
/**
 * Cache SET helper with JSON serialization and optional TTL (seconds).
 */
export async function cacheSet(key, value, ttlSeconds) {
    if (!isRedisReady() || !redisClient)
        return false;
    try {
        const serialized = JSON.stringify(value);
        if (ttlSeconds && ttlSeconds > 0) {
            await redisClient.set(key, serialized, 'EX', ttlSeconds);
        }
        else {
            await redisClient.set(key, serialized);
        }
        return true;
    }
    catch (err) {
        logger.warn({ key, err: err?.message }, '[Redis Cache] SET error');
        return false;
    }
}
/**
 * Cache DEL helper for one or multiple keys.
 */
export async function cacheDel(...keys) {
    if (!isRedisReady() || !redisClient || keys.length === 0)
        return false;
    try {
        await redisClient.del(...keys);
        return true;
    }
    catch (err) {
        logger.warn({ err: err?.message }, '[Redis Cache] DEL error');
        return false;
    }
}
/**
 * Cache DEL pattern helper (scans and deletes keys matching a wildcard pattern, e.g. "courses:*").
 */
export async function cacheDelPattern(pattern) {
    if (!isRedisReady() || !redisClient)
        return 0;
    try {
        let cursor = '0';
        let deletedCount = 0;
        do {
            const [nextCursor, keys] = await redisClient.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
            cursor = nextCursor;
            if (keys.length > 0) {
                await redisClient.del(...keys);
                deletedCount += keys.length;
            }
        } while (cursor !== '0');
        return deletedCount;
    }
    catch (err) {
        logger.warn({ pattern, err: err?.message }, '[Redis Cache] DEL pattern error');
        return 0;
    }
}
const inFlightCacheFetches = new Map();
/**
 * Redis-backed read-through cache with stampede protection:
 * - Coalesces simultaneous misses on the same worker into a single DB call.
 * - Optionally acquires a short-lived Redis NX mutex (`useClusterLock`) across PM2 workers
 *   so expensive aggregations do not stampede MongoDB when Redis keys expire.
 */
export async function cacheCoalescedFetch(key, ttlSeconds, fetcher, options) {
    if (!options?.bypassRead) {
        const cached = await cacheGet(key);
        if (cached !== null) {
            return { data: cached, fromCache: true };
        }
    }
    const existingFlight = inFlightCacheFetches.get(key);
    if (existingFlight) {
        const data = (await existingFlight);
        return { data, fromCache: true };
    }
    const flightPromise = (async () => {
        const client = getRedisClient();
        const useLock = Boolean(options?.useClusterLock && isRedisReady() && client);
        const lockKey = `lock:cache:${key}`;
        const lockTtlMs = Math.max(1000, Math.min(15000, options?.lockTtlMs ?? 4000));
        let lockAcquired = false;
        try {
            if (useLock && client) {
                const token = await client.set(lockKey, '1', 'PX', lockTtlMs, 'NX').catch(() => null);
                lockAcquired = token === 'OK';
                if (!lockAcquired && !options?.bypassRead) {
                    // Another PM2 worker is populating this cache key; wait briefly for it to land
                    for (let attempt = 0; attempt < 2; attempt++) {
                        await new Promise((r) => setTimeout(r, 120));
                        const peerPopulated = await cacheGet(key);
                        if (peerPopulated !== null) {
                            return peerPopulated;
                        }
                    }
                }
            }
            const fresh = await fetcher();
            await cacheSet(key, fresh, ttlSeconds);
            return fresh;
        }
        finally {
            if (lockAcquired && client && isRedisReady()) {
                await client.del(lockKey).catch(() => { });
            }
        }
    })();
    inFlightCacheFetches.set(key, flightPromise);
    try {
        const data = await flightPromise;
        return { data, fromCache: false };
    }
    finally {
        if (inFlightCacheFetches.get(key) === flightPromise) {
            inFlightCacheFetches.delete(key);
        }
    }
}
