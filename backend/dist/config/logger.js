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
            'req.headers["x-goog-api-key"]',
            'req.headers["x-razorpay-signature"]',
            'req.body.password',
            'req.body.newPassword',
            'req.body.currentPassword',
            'req.body.otp',
            'req.body.otpCode',
            'req.body.firebaseToken',
            'req.body.geminiApiKey',
            'req.body.credential',
            'req.body.accessToken',
            'req.body.idToken',
            'password',
            '*.password',
            'otp',
            '*.otp',
            'otpCode',
            '*.otpCode',
            'token',
            'refreshToken',
            'firebaseToken',
            'accessToken',
            'idToken',
            'secret',
            '*.secret',
            'apiKey',
            '*.apiKey',
            'app_key',
            'smtp_pass',
            'SMTP_PASS',
            'key_secret',
            'razorpay_signature',
            'razorpay_payment_id',
            'jwt_secret',
            'JWT_SECRET',
            'MONGO_URI',
            'REDIS_URL',
            'GEMINI_API_KEY',
            'LIVEKIT_API_SECRET',
            'CLOUDINARY_API_SECRET',
            'WHATSAPP_ACCESS_TOKEN',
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
