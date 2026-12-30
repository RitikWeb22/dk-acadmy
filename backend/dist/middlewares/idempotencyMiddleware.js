import crypto from 'crypto';
import { getRedisClient, isRedisReady } from '../config/redis.js';
import { logger } from '../config/logger.js';
const KEY_REGEX = /^[a-zA-Z0-9_\-:.]{8,128}$/;
const MAX_MEMORY_RECORDS = 5000;
const memoryStore = new Map();
const pruneMemoryStore = () => {
    if (memoryStore.size < MAX_MEMORY_RECORDS)
        return;
    const now = Date.now();
    for (const [k, v] of memoryStore.entries()) {
        if (v.expiresAt <= now)
            memoryStore.delete(k);
        if (memoryStore.size < MAX_MEMORY_RECORDS - 500)
            break;
    }
};
const hashRequestBody = (body) => {
    try {
        return crypto.createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex').slice(0, 32);
    }
    catch {
        return 'unhashable';
    }
};
/**
 * Redis-backed HTTP Idempotency-Key middleware.
 * - Prevents duplicate charges/enrollments on client retries or double-clicks.
 * - Returns `409 Conflict` while an identical key is still in flight.
 * - Replays the cached JSON response with `X-Idempotency-Replay: true` once completed.
 * - Rejects reusing the same key with a different request payload (`422 Unprocessable Entity`).
 * - Releases the lock automatically on 5xx responses so transient failures can be retried.
 */
export const idempotencyMiddleware = (options = {}) => {
    const namespace = options.namespace || 'http';
    const ttlSeconds = Math.max(60, options.ttlSeconds ?? 86400);
    const lockTtlMs = Math.max(5000, options.lockTtlMs ?? 30000);
    const required = options.required ?? false;
    return async (req, res, next) => {
        const rawHeader = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];
        const rawKey = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
        const key = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (!key) {
            if (required) {
                res.status(400).json({
                    success: false,
                    message: 'Missing required Idempotency-Key header.'
                });
                return;
            }
            next();
            return;
        }
        if (!KEY_REGEX.test(key)) {
            res.status(400).json({
                success: false,
                message: 'Invalid Idempotency-Key format. Use 8-128 alphanumeric, dash, underscore, colon, or dot characters.'
            });
            return;
        }
        const userId = String(req.user?.id || req.ip || 'anon');
        const storageKey = `idemp:${namespace}:${userId}:${req.method}:${req.baseUrl}${req.path}:${key}`;
        const payloadHash = hashRequestBody(req.body);
        const client = getRedisClient();
        const useRedis = isRedisReady() && client !== null;
        let acquired = false;
        const processingRecord = {
            status: 'processing',
            payloadHash,
            expiresAt: Date.now() + lockTtlMs
        };
        try {
            if (useRedis && client) {
                const setOk = await client.set(storageKey, JSON.stringify(processingRecord), 'PX', lockTtlMs, 'NX');
                if (setOk === 'OK') {
                    acquired = true;
                }
                else {
                    const existingRaw = await client.get(storageKey);
                    if (existingRaw) {
                        const existing = JSON.parse(existingRaw);
                        if (existing.payloadHash !== payloadHash) {
                            res.status(422).json({
                                success: false,
                                message: 'Idempotency-Key was already used with a different request payload.'
                            });
                            return;
                        }
                        if (existing.status === 'completed' && existing.statusCode !== undefined) {
                            res.setHeader('X-Idempotency-Replay', 'true');
                            res.status(existing.statusCode).json(existing.body);
                            return;
                        }
                    }
                    res.setHeader('Retry-After', '1');
                    res.status(409).json({
                        success: false,
                        message: 'A request with this Idempotency-Key is currently being processed. Please retry shortly.'
                    });
                    return;
                }
            }
            else {
                pruneMemoryStore();
                const existing = memoryStore.get(storageKey);
                if (existing && existing.expiresAt > Date.now()) {
                    if (existing.payloadHash !== payloadHash) {
                        res.status(422).json({
                            success: false,
                            message: 'Idempotency-Key was already used with a different request payload.'
                        });
                        return;
                    }
                    if (existing.status === 'completed' && existing.statusCode !== undefined) {
                        res.setHeader('X-Idempotency-Replay', 'true');
                        res.status(existing.statusCode).json(existing.body);
                        return;
                    }
                    res.setHeader('Retry-After', '1');
                    res.status(409).json({
                        success: false,
                        message: 'A request with this Idempotency-Key is currently being processed. Please retry shortly.'
                    });
                    return;
                }
                memoryStore.set(storageKey, processingRecord);
                acquired = true;
            }
        }
        catch (err) {
            logger.warn({ err: err?.message, storageKey }, '[Idempotency] Storage check error; proceeding without lock');
            next();
            return;
        }
        if (!acquired) {
            next();
            return;
        }
        // Capture response body to store on completion
        const originalJson = res.json.bind(res);
        let stored = false;
        const persistOutcome = async (statusCode, body) => {
            if (stored)
                return;
            stored = true;
            try {
                if (statusCode >= 500) {
                    // Allow safe retries on server errors
                    if (useRedis && client)
                        await client.del(storageKey).catch(() => { });
                    else
                        memoryStore.delete(storageKey);
                    return;
                }
                const completedRecord = {
                    status: 'completed',
                    statusCode,
                    body,
                    payloadHash,
                    expiresAt: Date.now() + ttlSeconds * 1000
                };
                if (useRedis && client) {
                    await client.set(storageKey, JSON.stringify(completedRecord), 'EX', ttlSeconds).catch(() => { });
                }
                else {
                    memoryStore.set(storageKey, completedRecord);
                }
            }
            catch {
                // Non-fatal
            }
        };
        res.json = ((body) => {
            void persistOutcome(res.statusCode, body);
            return originalJson(body);
        });
        res.on('close', () => {
            if (!stored && !res.writableEnded) {
                // Client aborted before response finished; release in-flight lock
                if (useRedis && client)
                    void client.del(storageKey).catch(() => { });
                else
                    memoryStore.delete(storageKey);
            }
        });
        next();
    };
};
