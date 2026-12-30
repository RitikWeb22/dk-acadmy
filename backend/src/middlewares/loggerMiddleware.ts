import type { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { logger } from '../config/logger.js';
import { recordApiLatency } from '../utils/latencyTracker.js';

declare global {
  namespace Express {
    interface Request {
      id?: string;
    }
  }
}

/**
 * High-performance Structured HTTP Request Logger powered by Pino.
 * Attaches unique correlation ID and logs duration, status code, and IP.
 */
export const requestLogger = (req: Request, res: Response, next: NextFunction): void => {
  const requestId = (req.headers['x-request-id'] as string) || crypto.randomUUID();
  req.id = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startTime = Date.now();

  res.on('finish', () => {
    const durationMs = Date.now() - startTime;
    const url = req.originalUrl || req.url;

    // Skip verbose logs for health checks
    if (url.startsWith('/health') || url.startsWith('/api/v1/health')) {
      return;
    }

    // Track rolling p50/p95/p99 API latency globally and per normalized route
    recordApiLatency(req.method, url, res.statusCode, durationMs, {
      requestId,
      traceId: req.traceId
    });

    const logData = {
      requestId,
      traceId: req.traceId,
      spanId: req.spanId,
      method: req.method,
      url,
      statusCode: res.statusCode,
      durationMs,
      ip: req.ip || req.socket.remoteAddress,
      userAgent: req.headers['user-agent']
    };

    if (res.statusCode >= 500) {
      logger.error(logData, `[HTTP ${res.statusCode}] ${req.method} ${url} failed in ${durationMs}ms`);
    } else if (res.statusCode >= 400) {
      logger.warn(logData, `[HTTP ${res.statusCode}] ${req.method} ${url} in ${durationMs}ms`);
    } else {
      logger.info(logData, `[HTTP ${res.statusCode}] ${req.method} ${url} completed in ${durationMs}ms`);
    }
  });

  next();
};
