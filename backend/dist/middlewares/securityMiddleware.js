import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
/**
 * Global API Rate Limiter
 * Restricts excessive automated traffic, API scanning, and brute force flooding.
 */
export const globalApiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 1000, // Balanced production ceiling per IP
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => {
        // Only skip rate limiting for cryptographically verified administrative tokens
        const auth = req.headers.authorization;
        if (auth && auth.startsWith('Bearer ')) {
            try {
                const token = auth.split(' ')[1];
                const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
                const role = String(decoded?.role || '').toUpperCase();
                if (['SUPER_ADMIN', 'ADMIN', 'DIRECTOR'].includes(role)) {
                    return true;
                }
            }
            catch {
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
 * Strict Auth Limiter for sensitive endpoints like login & password reset
 */
export const sensitiveActionLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30, // 30 attempts per 15 minutes
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many authentication attempts. For your security, access has been temporarily delayed. Please retry in 15 minutes.'
    }
});
/**
 * Payment Order & Verification Limiter
 * Prevents unauthenticated Razorpay order spam and checkout abuse.
 */
export const paymentActionLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 40, // 40 payment attempts per 15 minutes per IP
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many payment requests from this IP. Please wait a few minutes and try again.'
    }
});
/**
 * AI / Expensive Compute Limiter (Gemini Auto-Fix, OCR, Live Token)
 */
export const aiActionLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 60, // 60 AI requests per 5 minutes per IP
    standardHeaders: true,
    legacyHeaders: false,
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
function sanitizeObject(obj) {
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
        }
        else {
            obj[key] = sanitizeObject(obj[key]);
        }
    }
    return obj;
}
export const sanitizeInputs = (req, _res, next) => {
    if (req.body && typeof req.body === 'object') {
        sanitizeObject(req.body);
    }
    if (req.query && typeof req.query === 'object') {
        sanitizeObject(req.query);
    }
    if (req.params && typeof req.params === 'object') {
        sanitizeObject(req.params);
    }
    next();
};
