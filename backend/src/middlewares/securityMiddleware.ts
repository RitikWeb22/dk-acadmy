import type { Request, Response, NextFunction, RequestHandler } from 'express';
import rateLimit, {
  type Options as RateLimitOptions,
  type Store as RateLimitStore,
  type ClientRateLimitInfo,
  type IncrementResponse
} from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { verifyAccessToken } from '../utils/jwt.js';
import { SecurityRule } from '../models/SecurityRule.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import {
  getRedisClient,
  isRedisReady,
  wasRedisInitAttempted,
  sanitizeRedisError
} from '../config/redis.js';

export type RateLimitFailurePolicy = 'fail-closed' | 'degraded-pass';

let forceRedisFailurePolicyForTest = false;
export const setForceRedisFailurePolicyForTest = (enabled: boolean): void => {
  forceRedisFailurePolicyForTest = enabled;
};

const lastErrorLogByPrefix = new Map<string, number>();
const logRateLimiterFailureThrottled = (prefix: string, mode: RateLimitFailurePolicy, reason: string) => {
  const now = Date.now();
  const prev = lastErrorLogByPrefix.get(prefix) || 0;
  if (now - prev < 10000) return;
  lastErrorLogByPrefix.set(prefix, now);
  if (mode === 'fail-closed') {
    logger.error({ prefix, mode, reason }, '[RateLimit] Redis backend unavailable — failing closed (503)');
  } else {
    logger.warn({ prefix, mode, reason }, '[RateLimit] Redis backend unavailable — passing through in controlled degraded mode');
  }
};

/**
 * Wraps `rate-limit-redis` RedisStore around the singleton ioredis client:
 * - Never creates a Redis connection per request or per limiter.
 * - Defers Lua script loading until Redis is ready (no spurious startup SCRIPT LOAD errors).
 * - Preserves unique key prefixes & PX expiry across PM2 cluster workers.
 */
class LazySharedRedisStore implements RateLimitStore {
  public readonly prefix: string;
  public readonly localKeys = false;
  private readonly inner: RedisStore;
  private initOptions: Partial<RateLimitOptions> | null = null;
  private scriptsLoadedForClient: unknown = null;

  constructor(prefix: string) {
    this.prefix = prefix;
    this.inner = new RedisStore({
      prefix,
      sendCommand: async (...args: string[]): Promise<RedisReply> => {
        const client = getRedisClient();
        if (!client || !isRedisReady()) {
          throw new Error('REDIS_RATE_LIMIT_BACKEND_UNAVAILABLE');
        }
        const [cmd, ...rest] = args;
        return (await client.call(cmd, ...rest)) as RedisReply;
      }
    });
  }

  public init(options: Partial<RateLimitOptions>): void {
    this.initOptions = options;
    this.inner.windowMs = Number(options.windowMs) || 60000;
    if (isRedisReady()) {
      void this.ensureInitialized();
    }
  }

  private async ensureInitialized(): Promise<void> {
    const client = getRedisClient();
    if (!client || !isRedisReady() || !this.initOptions) return;
    if (this.scriptsLoadedForClient === client) return;
    this.scriptsLoadedForClient = client;
    try {
      await this.inner.init(this.initOptions as RateLimitOptions);
    } catch (err) {
      this.scriptsLoadedForClient = null;
      throw err;
    }
  }

  public async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    await this.ensureInitialized();
    return this.inner.get(key);
  }

  public async increment(key: string): Promise<IncrementResponse> {
    await this.ensureInitialized();
    return this.inner.increment(key);
  }

  public async decrement(key: string): Promise<void> {
    await this.ensureInitialized();
    return this.inner.decrement(key);
  }

  public async resetKey(key: string): Promise<void> {
    await this.ensureInitialized();
    return this.inner.resetKey(key);
  }
}

export interface DistributedLimiterConfig {
  prefix: string;
  windowMs: number;
  max: number;
  failurePolicy: RateLimitFailurePolicy;
  message: Record<string, any> | string;
  keyGenerator?: (req: Request, res: Response) => string;
  skip?: (req: Request, res: Response) => boolean | Promise<boolean>;
  handler?: (req: Request, res: Response, next: NextFunction, options: any) => void;
}

/**
 * Creates a distributed express-rate-limit middleware backed by `rate-limit-redis`
 * and the shared ioredis singleton connection, with explicit fail-closed or controlled
 * degraded failure semantics when Redis is unavailable.
 */
export const createDistributedRateLimiter = (config: DistributedLimiterConfig): RequestHandler => {
  const redisStore = new LazySharedRedisStore(config.prefix);

  const redisMiddleware = rateLimit({
    windowMs: config.windowMs,
    max: config.max,
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: false,
    store: redisStore,
    keyGenerator: config.keyGenerator,
    message: config.message,
    handler: config.handler
  });

  // Used strictly in isolated `NODE_ENV=test` suites where `initRedis()` was never started
  const uninitializedTestOnlyLimiter = rateLimit({
    windowMs: config.windowMs,
    max: config.max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: config.keyGenerator,
    message: config.message,
    handler: config.handler
  });

  const handleUnavailable = (req: Request, res: Response, next: NextFunction, reason: string) => {
    logRateLimiterFailureThrottled(config.prefix, config.failurePolicy, reason);
    if (config.failurePolicy === 'fail-closed') {
      res.status(503).json({
        success: false,
        code: 'RATE_LIMIT_BACKEND_UNAVAILABLE',
        message: 'Security rate-limiting service is temporarily unavailable. Please retry shortly.'
      });
      return;
    }
    // Controlled degraded mode for non-sensitive traffic: explicitly mark degraded state without
    // claiming distributed `RateLimit-*` counters from per-worker MemoryStore.
    res.setHeader('X-RateLimit-Status', 'degraded-redis-unavailable');
    next();
  };

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (config.skip) {
      try {
        const shouldSkip = await config.skip(req, res);
        if (shouldSkip) {
          next();
          return;
        }
      } catch {
        // Proceed to enforce limiter if skip check throws
      }
    }

    if (!isRedisReady()) {
      if (env.NODE_ENV === 'test' && !wasRedisInitAttempted() && !forceRedisFailurePolicyForTest) {
        uninitializedTestOnlyLimiter(req, res, next);
        return;
      }
      handleUnavailable(req, res, next, 'Redis client is not ready');
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      redisMiddleware(req, res, (err?: any) => {
        if (err) {
          handleUnavailable(req, res, next, sanitizeRedisError(err));
          done();
          return;
        }
        next();
        done();
      });

      // Resolve if express-rate-limit already sent a 429 response cleanly
      res.once('finish', done);
    });
  };
};

/**
 * Global API Rate Limiter
 * Restricts excessive automated traffic, API scanning, and brute force flooding.
 * Uses controlled degraded pass-through if Redis is unavailable so public traffic is not blackholed,
 * without falling back to deceptive worker-local MemoryStore counters.
 */
export const globalApiLimiter = createDistributedRateLimiter({
  prefix: 'rl:global:',
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // Balanced production ceiling per IP
  failurePolicy: 'degraded-pass',
  skip: (req) => {
    // Allow whitelisted / trusted IPs
    const ip = extractClientIp(req);
    if (whitelistedIpsCache.has(ip)) return true;

    // Only skip rate limiting for cryptographically verified administrative tokens
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) {
      try {
        const token = auth.split(' ')[1];
        const decoded = verifyAccessToken(token);
        const role = String(decoded?.role || '').toUpperCase();
        if (['SUPER_ADMIN', 'ADMIN', 'DIRECTOR'].includes(role)) {
          return true;
        }
      } catch {
        // Invalid/forged token must still be rate-limited
      }
    }
    return false;
  },
  message: {
    success: false,
    message: 'Rate limit exceeded: Too many requests from this IP address. Please try again later.'
  },
  handler: (req: Request, res: Response, _next: NextFunction, options: any) => {
    const ip = extractClientIp(req);
    recordRateLimitHit(ip, req.originalUrl || req.path || '/', String(req.headers['user-agent'] || ''), 'rl:global:');
    res.status(options.statusCode || 429).json(options.message);
  }
});

/**
 * Strict Auth Limiter for sensitive endpoints like login & password reset (fail-closed)
 */
export const sensitiveActionLimiter = createDistributedRateLimiter({
  prefix: 'rl:sensitive:',
  windowMs: 15 * 60 * 1000,
  max: 30, // 30 attempts per 15 minutes
  failurePolicy: 'fail-closed',
  message: {
    success: false,
    message: 'Too many authentication attempts. For your security, access has been temporarily delayed. Please retry in 15 minutes.'
  }
});

/**
 * Payment Order & Verification Limiter (fail-closed)
 * Prevents unauthenticated Razorpay order spam and checkout abuse.
 */
export const paymentActionLimiter = createDistributedRateLimiter({
  prefix: 'rl:payment:',
  windowMs: 15 * 60 * 1000,
  max: 40, // 40 payment attempts per 15 minutes per IP
  failurePolicy: 'fail-closed',
  message: {
    success: false,
    message: 'Too many payment requests from this IP. Please wait a few minutes and try again.'
  }
});

/**
 * AI / Expensive Compute Limiter (Gemini Auto-Fix, OCR, Live Token) (fail-closed)
 */
export const aiActionLimiter = createDistributedRateLimiter({
  prefix: 'rl:ai:',
  windowMs: 5 * 60 * 1000,
  max: 60, // 60 AI requests per 5 minutes per IP
  failurePolicy: 'fail-closed',
  message: {
    success: false,
    message: 'AI processing rate limit exceeded. Please wait briefly before retrying.'
  }
});

/**
 * NoSQL & Parameter Pollution Sanitizer
 * Recursively removes MongoDB operator keys (e.g. $gt, $ne, $regex) and dotted keys
 * to stop NoSQL injection attacks dead in their tracks.
 */
const DANGEROUS_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeObject(obj: any): any {
  if (!obj || typeof obj !== 'object') {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(sanitizeObject);
  }

  for (const key of Object.keys(obj)) {
    // Check for MongoDB injection operators, dot notation, or JS prototype pollution keys
    if (key.startsWith('$') || key.includes('.') || DANGEROUS_PROTO_KEYS.has(key)) {
      delete obj[key];
    } else {
      obj[key] = sanitizeObject(obj[key]);
    }
  }

  return obj;
}

export const sanitizeInputs = (req: Request, _res: Response, next: NextFunction): void => {
  if (req.body && typeof req.body === 'object') {
    sanitizeObject(req.body);
  }
  if (req.query && typeof req.query === 'object') {
    // Express 5 defines `req.query` as an uncached getter that re-parses the URL query string
    // on each access; sanitize a copy and shadow `req.query` as an own data property so
    // downstream handlers observe the sanitized object instead of the raw getter output.
    const sanitizedQuery = sanitizeObject({ ...req.query });
    try {
      Object.defineProperty(req, 'query', {
        value: sanitizedQuery,
        writable: true,
        configurable: true,
        enumerable: true
      });
    } catch {
      // Fallback for non-configurable mock request objects in unit tests
      sanitizeObject(req.query);
    }
  }
  if (req.params && typeof req.params === 'object') {
    sanitizeObject(req.params);
  }
  next();
};

// ============================================================================
// IP Security Rules Cache, Live 429 Tracker & Admin Block/Unblock Controls
// ============================================================================

export interface RateLimitHitRecord {
  ip: string;
  count: number;
  lastPath: string;
  lastUserAgent: string;
  lastLimiter: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

const MAX_TRACKED_IPS = 150;
const RULE_SYNC_INTERVAL_MS = 30_000;
const blockedIpsCache = new Map<string, { reason: string; expiresAt: number | null }>();
const whitelistedIpsCache = new Set<string>();
const recentRateLimitHits = new Map<string, RateLimitHitRecord>();
let lastRuleSyncAt = 0;
let isRuleSyncRunning = false;

export const normalizeIp = (raw: string): string => {
  const cleaned = String(raw || '').trim().split(',')[0].trim();
  if (!cleaned) return '';
  if (cleaned.startsWith('::ffff:')) return cleaned.slice(7);
  if (cleaned === '::1') return '127.0.0.1';
  return cleaned;
};

export const extractClientIp = (req: Request): string => {
  // Rely on Express req.ip (respects `trust proxy: 1`) to prevent X-Forwarded-For spoofing
  const expressIp = normalizeIp(req.ip || '');
  if (expressIp) {
    return expressIp;
  }
  const socketIp = normalizeIp(req.socket?.remoteAddress || '');
  if (socketIp) {
    return socketIp;
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return normalizeIp(realIp);
  }
  return '';
};

export const recordRateLimitHit = (
  ip: string,
  path: string,
  userAgent: string,
  limiter: string
): void => {
  const normalized = normalizeIp(ip);
  if (!normalized) return;
  const nowIso = new Date().toISOString();
  const existing = recentRateLimitHits.get(normalized);
  if (existing) {
    existing.count += 1;
    existing.lastPath = path.slice(0, 180);
    existing.lastUserAgent = userAgent.slice(0, 180);
    existing.lastLimiter = limiter;
    existing.lastSeenAt = nowIso;
    recentRateLimitHits.delete(normalized);
    recentRateLimitHits.set(normalized, existing);
  } else {
    if (recentRateLimitHits.size >= MAX_TRACKED_IPS) {
      const oldestKey = recentRateLimitHits.keys().next().value;
      if (oldestKey) recentRateLimitHits.delete(oldestKey);
    }
    recentRateLimitHits.set(normalized, {
      ip: normalized,
      count: 1,
      lastPath: path.slice(0, 180),
      lastUserAgent: userAgent.slice(0, 180),
      lastLimiter: limiter,
      firstSeenAt: nowIso,
      lastSeenAt: nowIso
    });
  }
};

export const getRecentRateLimitHits = (): RateLimitHitRecord[] => {
  return Array.from(recentRateLimitHits.values()).sort(
    (a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime()
  );
};

export const syncSecurityRulesCache = async (force = false): Promise<void> => {
  const now = Date.now();
  if (!force && (isRuleSyncRunning || now - lastRuleSyncAt < RULE_SYNC_INTERVAL_MS)) return;
  isRuleSyncRunning = true;
  try {
    const docs: any[] = await SecurityRule.find({}).lean();
    const nextBlocked = new Map<string, { reason: string; expiresAt: number | null }>();
    const nextWhitelist = new Set<string>();
    for (const doc of docs) {
      const ip = normalizeIp(doc.ip);
      if (!ip) continue;
      if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= now) {
        continue;
      }
      if (doc.status === 'blocked') {
        nextBlocked.set(ip, {
          reason: doc.reason || 'Blocked by administrator',
          expiresAt: doc.expiresAt ? new Date(doc.expiresAt).getTime() : null
        });
      } else if (doc.status === 'whitelisted') {
        nextWhitelist.add(ip);
      }
    }
    blockedIpsCache.clear();
    nextBlocked.forEach((val, key) => blockedIpsCache.set(key, val));
    whitelistedIpsCache.clear();
    nextWhitelist.forEach((ip) => whitelistedIpsCache.add(ip));
    lastRuleSyncAt = Date.now();
  } catch (err) {
    logger.warn({ err }, '[Security] Failed to sync IP security rules cache');
  } finally {
    isRuleSyncRunning = false;
  }
};

export const clearIpRateLimit = async (rawIp: string): Promise<number> => {
  const ip = normalizeIp(rawIp);
  if (!ip) return 0;
  recentRateLimitHits.delete(ip);
  let deleted = 0;
  if (isRedisReady()) {
    try {
      const client = getRedisClient();
      if (client) {
        const prefixes = ['rl:global:', 'rl:sensitive:', 'rl:payment:', 'rl:ai:', 'rl:verify-cert:'];
        const candidates = [ip, `::ffff:${ip}`];
        const keys: string[] = [];
        for (const p of prefixes) {
          for (const c of candidates) {
            keys.push(`${p}${c}`);
          }
        }
        if (keys.length > 0) {
          const res = await client.del(keys);
          deleted = Number(res) || 0;
        }
      }
    } catch (err) {
      logger.warn({ err, ip }, '[Security] Failed to clear Redis rate limit keys');
    }
  }
  return deleted;
};

const isVerifiedAdminRequest = (req: Request): boolean => {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return false;
  try {
    const decoded = verifyAccessToken(auth.split(' ')[1]);
    const role = String(decoded?.role || '').toUpperCase();
    return ['SUPER_ADMIN', 'ADMIN', 'DIRECTOR'].includes(role);
  } catch {
    return false;
  }
};

/**
 * Per-IP block gate mounted before API routes.
 * Never blocks health checks, admin login, maintenance status, or verified admins.
 */
export const ipBlockGate = (req: Request, res: Response, next: NextFunction): void => {
  void syncSecurityRulesCache(false);

  const reqPath = req.path || '';
  if (
    reqPath.startsWith('/health') ||
    reqPath === '/auth/admin-login' ||
    reqPath === '/security/maintenance-status' ||
    isVerifiedAdminRequest(req)
  ) {
    next();
    return;
  }

  const ip = extractClientIp(req);
  if (!ip || whitelistedIpsCache.has(ip)) {
    next();
    return;
  }

  const blockEntry = blockedIpsCache.get(ip);
  if (!blockEntry) {
    next();
    return;
  }

  if (blockEntry.expiresAt && blockEntry.expiresAt <= Date.now()) {
    blockedIpsCache.delete(ip);
    next();
    return;
  }

  recordRateLimitHit(ip, req.originalUrl || reqPath, String(req.headers['user-agent'] || ''), 'manual-block');
  res.status(403).json({
    success: false,
    code: 'IP_BLOCKED',
    message: 'Access from your IP address has been temporarily restricted by the administrator.'
  });
};

