import type { Request, Response, NextFunction, RequestHandler } from 'express';
import rateLimit, {
  type Options as RateLimitOptions,
  type Store as RateLimitStore,
  type ClientRateLimitInfo,
  type IncrementResponse
} from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { verifyAccessToken } from '../utils/jwt.js';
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
    message: config.message
  });

  // Used strictly in isolated `NODE_ENV=test` suites where `initRedis()` was never started
  const uninitializedTestOnlyLimiter = rateLimit({
    windowMs: config.windowMs,
    max: config.max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: config.keyGenerator,
    message: config.message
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

