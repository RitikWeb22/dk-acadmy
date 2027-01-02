import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import helmet from 'helmet';
import compression from 'compression';
import { brotliMiddleware } from './middlewares/brotliMiddleware.js';
import { env } from './config/env.js';
import apiRoutes from './routes/apiRoutes.js';
import { handleRazorpayWebhook } from './controllers/paymentController.js';
import { notFound, errorHandler } from './middlewares/errorMiddleware.js';
import { sanitizeInputs, globalApiLimiter, ipBlockGate } from './middlewares/securityMiddleware.js';
import { requestLogger } from './middlewares/loggerMiddleware.js';
import { tracingMiddleware } from './middlewares/tracingMiddleware.js';
import { requestTimeout } from './middlewares/timeoutMiddleware.js';
import { generateDynamicSitemapXml, resolveRouteMeta, injectMetaIntoHtml, buildLlmsTxt, buildMcpServerCard, buildMarkdownForRoute } from './utils/seoRenderer.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const app = express();
// 1. Propagate W3C traceparent (OpenTelemetry-compatible) and assign correlation IDs for structured Pino logging
app.use(tracingMiddleware);
app.use(requestLogger);
// Fast-path favicon handler: resolved once at boot to avoid sync fs.existsSync per request
const resolvedFaviconPath = [
    path.join(__dirname, '../public/favicon.ico'),
    path.join(process.cwd(), 'backend', 'public', 'favicon.ico'),
    path.join(process.cwd(), 'public', 'favicon.ico'),
    path.join(__dirname, '../../frontend/dist/favicon.ico')
].find((candidate) => fs.existsSync(candidate));
app.get('/favicon.ico', (_req, res) => {
    if (resolvedFaviconPath) {
        res.setHeader('Content-Type', 'image/x-icon');
        res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
        return res.sendFile(resolvedFaviconPath);
    }
    return res.status(204).end();
});
// 2. Request Timeout Middleware (prevents hung socket/DB connections)
app.use(requestTimeout({ defaultTimeoutMs: 30000, extendedTimeoutMs: 120000 }));
// Trust reverse proxy (for rate limiting, IP resolution behind Nginx/Render/Cloudflare)
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.set('etag', 'strong'); // Enables HTTP 304 conditional cache validation
// High-performance Brotli (br) with automatic gzip/deflate fallback for static assets and API JSON payloads
app.use(brotliMiddleware({ threshold: 1024, quality: 4 }));
app.use(compression({
    level: 6,
    threshold: 1024,
    filter: (req, res) => {
        if (req.headers && req.headers['x-no-compression']) {
            return false;
        }
        return compression.filter ? compression.filter(req, res) : true;
    }
}));
// Enhanced Security Headers (Helmet with strict Content-Security-Policy)
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: [
                "'self'",
                "'unsafe-inline'",
                'https://cdn.jsdelivr.net',
                'https://checkout.razorpay.com',
                'https://*.razorpay.com',
                'https://cdn.razorpay.com',
                'https://accounts.google.com',
                'https://*.google.com',
                'https://apis.google.com',
                'https://www.googletagmanager.com',
                'https://*.googletagmanager.com',
                'https://www.google-analytics.com',
                'https://*.google-analytics.com',
                'https://*.doubleclick.net',
                'https://*.google.com',
                'https://www.google.com',
                'https://*.google.co.in',
                'https://www.google.co.in',
                'https://connect.facebook.net',
                'https://www.youtube.com',
                'https://*.youtube.com',
                'https://s.ytimg.com',
                'https://*.ytimg.com'
            ],
            scriptSrcAttr: ["'none'"],
            styleSrc: [
                "'self'",
                "'unsafe-inline'",
                'https://fonts.googleapis.com',
                'https://cdn.jsdelivr.net',
                'https://fonts.cdnfonts.com',
                'https://cdnfonts.com',
                'https://*.cdnfonts.com',
                'https://accounts.google.com',
                'https://*.google.com',
                'https://*.gstatic.com'
            ],
            styleSrcAttr: ["'unsafe-inline'"],
            fontSrc: [
                "'self'",
                'https://fonts.gstatic.com',
                'https://cdn.jsdelivr.net',
                'https://fonts.cdnfonts.com',
                'https://cdnfonts.com',
                'https://*.cdnfonts.com',
                'data:'
            ],
            imgSrc: [
                "'self'",
                'data:',
                'blob:',
                'https://res.cloudinary.com',
                'https://*.cloudinary.com',
                'https://images.unsplash.com',
                'https://*.unsplash.com',
                'https://unsplash.com',
                'https://*.razorpay.com',
                'https://cdn.razorpay.com',
                'https://lh3.googleusercontent.com',
                'https://*.googleusercontent.com',
                'https://img.youtube.com',
                'https://i.ytimg.com',
                'https://*.ytimg.com',
                'https://www.googletagmanager.com',
                'https://www.google-analytics.com',
                'https://*.google-analytics.com',
                'https://*.doubleclick.net',
                'https://*.google.com',
                'https://www.google.com',
                'https://*.google.co.in',
                'https://www.google.co.in',
                'https://*.analytics.google.com',
                'https://www.facebook.com',
                'https://*.facebook.com'
            ],
            mediaSrc: [
                "'self'",
                'blob:',
                'data:',
                'https://res.cloudinary.com',
                'https://*.cloudinary.com',
                'https://drive.google.com',
                'https://*.googleusercontent.com'
            ],
            connectSrc: [
                "'self'",
                'https://cdn.jsdelivr.net',
                'https://api.razorpay.com',
                'https://lumberjack.razorpay.com',
                'https://*.razorpay.com',
                ...(env.NODE_ENV !== 'production' ? ['https://lvh.me:*', 'ws://localhost:*', 'ws://127.0.0.1:*'] : []),
                'wss://*.dkacademyjee.com',
                'https://*.livekit.cloud',
                'wss://*.livekit.cloud',
                'https://res.cloudinary.com',
                'https://*.cloudinary.com',
                'https://accounts.google.com',
                'https://*.google.com',
                'https://apis.google.com',
                'https://generativelanguage.googleapis.com',
                'https://*.sentry.io',
                'https://*.ingest.sentry.io',
                'https://*.ingest.us.sentry.io',
                'https://*.ingest.de.sentry.io',
                'https://www.googletagmanager.com',
                'https://*.googletagmanager.com',
                'https://www.google-analytics.com',
                'https://*.google-analytics.com',
                'https://*.doubleclick.net',
                'https://*.google.com',
                'https://www.google.com',
                'https://*.google.co.in',
                'https://www.google.co.in',
                'https://*.analytics.google.com',
                'https://www.facebook.com',
                'https://*.facebook.com',
                'https://connect.facebook.net'
            ],
            frameSrc: [
                'https://api.razorpay.com',
                'https://checkout.razorpay.com',
                'https://*.razorpay.com',
                'https://accounts.google.com',
                'https://*.google.com',
                'https://www.youtube.com',
                'https://*.youtube.com',
                'https://www.youtube-nocookie.com',
                'https://*.youtube-nocookie.com',
                'https://player.vimeo.com',
                'https://drive.google.com',
                'https://docs.google.com',
                'https://www.googletagmanager.com'
            ],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            formAction: ["'self'"],
            frameAncestors: ["'none'"]
        }
    },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' }, // Enables Google Identity Services (GSI) & OAuth popups to communicate with window.opener / postMessage without getting blocked
    crossOriginResourcePolicy: { policy: 'same-origin' }, // Protected by default; cross-origin scoped to /uploads & /stream only
    crossOriginEmbedderPolicy: false,
    frameguard: { action: 'deny' }, // Clickjacking protection
    hsts: {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true
    },
    dnsPrefetchControl: { allow: false },
    xContentTypeOptions: true // Prevent MIME type sniffing
}));
// Explicit CORS Allowlist from validated environment configuration
const allowedOrigins = env.ALLOWED_ORIGINS_ARRAY;
const CORS_ALLOWED_HEADERS = [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'x-admin-request',
    'Idempotency-Key',
    'X-Idempotency-Key',
    'traceparent',
    'tracestate'
];
app.use(cors((req, callback) => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    // Allow requests with no origin (e.g. mobile native apps, curl, server-to-server)
    if (!origin) {
        return callback(null, {
            origin: true,
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
            allowedHeaders: CORS_ALLOWED_HEADERS
        });
    }
    // Always allow SAME-ORIGIN requests (e.g. frontend loaded on same host:port)
    if (host && (origin === `http://${host}` || origin === `https://${host}`)) {
        return callback(null, {
            origin: true,
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
            allowedHeaders: CORS_ALLOWED_HEADERS
        });
    }
    // Allow localhost and loopback IP origins ONLY outside production
    if (env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        return callback(null, {
            origin: true,
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
            allowedHeaders: CORS_ALLOWED_HEADERS
        });
    }
    // Allow production domain dkacademyjee.com & subdomains (HTTPS-only in production)
    if (env.NODE_ENV === 'production'
        ? /^https:\/\/([a-zA-Z0-9-]+\.)*dkacademyjee\.com(:\d+)?$/.test(origin)
        : /^https?:\/\/([a-zA-Z0-9-]+\.)*dkacademyjee\.com(:\d+)?$/.test(origin)) {
        return callback(null, {
            origin: true,
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
            allowedHeaders: CORS_ALLOWED_HEADERS
        });
    }
    // Check strict allowlist exact match (never treat '*' as credentialed origin)
    if (allowedOrigins.some((o) => o && o !== '*' && o === origin)) {
        return callback(null, {
            origin: true,
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
            allowedHeaders: CORS_ALLOWED_HEADERS
        });
    }
    // Reject unapproved origins cleanly without triggering 500 error logs
    return callback(null, { origin: false });
}));
// Razorpay Webhook endpoint mounted with raw body parser BEFORE global express.json()
// Exempted from globalApiLimiter per security architecture: authenticated strictly via
// X-Razorpay-Signature HMAC-SHA256 verification and protected by WebhookEvent DB idempotency.
app.post(['/api/v1/payment/webhook', '/api/payment/webhook'], express.raw({ type: 'application/json', limit: '1mb' }), handleRazorpayWebhook);
// Request body parsers with generous limits for rich media & base64 attachments
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ limit: '15mb', extended: true }));
// Lightweight prototype-safe Cookie parser (populates req.cookies for HttpOnly auth sessions)
app.use((req, _res, next) => {
    const cookies = Object.create(null);
    const header = req.headers.cookie;
    if (header && typeof header === 'string') {
        for (const part of header.split(';')) {
            const idx = part.indexOf('=');
            if (idx <= 0)
                continue;
            const key = part.slice(0, idx).trim();
            if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype')
                continue;
            const rawVal = part.slice(idx + 1).trim();
            try {
                cookies[key] = decodeURIComponent(rawVal);
            }
            catch {
                cookies[key] = rawVal;
            }
        }
    }
    req.cookies = cookies;
    next();
});
// NoSQL Injection & Input Sanitizer (recursively cleans req.body, req.query, req.params)
app.use(sanitizeInputs);
// Serve local media uploads statically with non-executable headers and scoped cross-origin policy
app.use('/uploads', (req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    if (/\.(docx|zip|bin)$/i.test(req.path)) {
        res.setHeader('Content-Disposition', 'attachment');
    }
    next();
}, express.static(path.join(process.cwd(), 'backend', 'public', 'uploads'), {
    dotfiles: 'ignore',
    maxAge: '1d'
}), express.static(path.join(process.cwd(), 'public', 'uploads'), {
    dotfiles: 'ignore',
    maxAge: '1d'
}));
// Mount Rate-Limited & IP-Block-Gated API Routes (supports both /api/v1 and /api)
app.use('/api/v1', ipBlockGate, globalApiLimiter, apiRoutes);
app.use('/api', ipBlockGate, globalApiLimiter, apiRoutes);
// Candidate directories for static React frontend build (prefer unified build output in backend/public)
const candidateFrontendDirs = [
    path.join(__dirname, '../public'),
    path.join(process.cwd(), 'backend', 'public'),
    path.join(process.cwd(), 'public'),
    path.join(__dirname, '../../frontend/dist'),
    path.join(process.cwd(), 'frontend', 'dist')
];
const resolvedFrontendDir = candidateFrontendDirs.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
// Dynamic XML Sitemap (includes static routes + all published MongoDB courses + custom CMS pages)
app.get('/sitemap.xml', async (_req, res) => {
    try {
        const xml = await generateDynamicSitemapXml();
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=600');
        res.status(200).send(xml);
    }
    catch {
        res.status(500).send('Unable to generate sitemap');
    }
});
// Plain-text llms.txt for AI agents & LLMs
app.get('/llms.txt', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).send(buildLlmsTxt());
});
// SEP-1649 MCP Server Card discovery endpoint
app.get('/.well-known/mcp/server-card.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).json(buildMcpServerCard());
});
if (resolvedFrontendDir) {
    const indexHtmlPath = path.join(resolvedFrontendDir, 'index.html');
    let cachedBaseHtml = null;
    try {
        cachedBaseHtml = fs.readFileSync(indexHtmlPath, 'utf-8');
    }
    catch {
        cachedBaseHtml = null;
    }
    // Serve static assets from frontend build with high-performance immutable caching
    app.use(express.static(resolvedFrontendDir, {
        maxAge: '1y',
        immutable: true,
        index: false,
        setHeaders: (res, filePath) => {
            if (filePath.endsWith('.html')) {
                res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
            }
            else if (/\.(js|css|png|jpg|jpeg|gif|ico|svg|woff2|woff|ttf|webp)$/i.test(filePath)) {
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
        }
    }));
    // SPA fallback with SSR-lite per-route HTML meta & JSON-LD injection for search & social bots
    app.use(async (req, res, next) => {
        if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/uploads')) {
            return next();
        }
        // Never serve index.html for missing assets/chunks (prevents MIME type script error on old client caches)
        if (req.path.startsWith('/assets/') ||
            /\.(js|css|map|png|jpg|jpeg|gif|ico|svg|woff2|woff|ttf|webp)$/i.test(req.path)) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            return res.status(404).json({ error: 'Asset not found', path: req.path });
        }
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Vary', 'Accept');
        res.setHeader('Link', '</llms.txt>; rel="alternate"; type="text/plain", </sitemap.xml>; rel="sitemap"; type="application/xml", </.well-known/mcp/server-card.json>; rel="describedby"; type="application/json"');
        if (cachedBaseHtml) {
            try {
                const meta = await resolveRouteMeta(req.path);
                const acceptHeader = String(req.headers.accept || '').toLowerCase();
                const prefersMarkdown = acceptHeader.includes('text/markdown') &&
                    (!acceptHeader.includes('text/html') ||
                        acceptHeader.indexOf('text/markdown') < acceptHeader.indexOf('text/html'));
                const statusCode = meta.isKnownRoute ? 200 : 404;
                if (prefersMarkdown) {
                    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
                    return res.status(statusCode).send(buildMarkdownForRoute(meta));
                }
                const renderedHtml = injectMetaIntoHtml(cachedBaseHtml, meta);
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                return res.status(statusCode).send(renderedHtml);
            }
            catch {
                return res.sendFile(indexHtmlPath);
            }
        }
        return res.sendFile(indexHtmlPath);
    });
}
else {
    // Fallback API root route when frontend is hosted separately
    app.get('/', (_req, res) => {
        res.json({
            message: 'Welcome to DK Academy JEE & BITSAT Official Backend Server',
            version: '1.0.0',
            documentation: '/api/v1/health'
        });
    });
}
// Error Handling for unhandled API and static routes
app.use(notFound);
app.use(errorHandler);
