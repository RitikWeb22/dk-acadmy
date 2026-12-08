import pino from 'pino';
import { env } from './env.js';
const isProduction = env.NODE_ENV === 'production';
const isTest = env.NODE_ENV === 'test';
export const logger = pino({
    level: isTest ? 'silent' : (isProduction ? 'info' : 'debug'),
    redact: {
        paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-access-token"]',
            'req.headers["x-gemini-api-key"]',
            'req.headers["x-razorpay-signature"]',
            'req.body.password',
            'req.body.newPassword',
            'req.body.currentPassword',
            'req.body.otp',
            'req.body.otpCode',
            'password',
            '*.password',
            'otp',
            '*.otp',
            'otpCode',
            '*.otpCode',
            'token',
            'refreshToken',
            'secret',
            '*.secret',
            'apiKey',
            '*.apiKey',
            'smtp_pass',
            'key_secret',
            'razorpay_signature',
            'razorpay_payment_id',
            'jwt_secret',
            'credential'
        ],
        censor: '[REDACTED]'
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    base: isProduction ? { pid: process.pid } : undefined,
    formatters: {
        level: (label) => ({ level: label })
    }
});
