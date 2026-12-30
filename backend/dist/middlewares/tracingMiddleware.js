import crypto from 'crypto';
import { logger } from '../config/logger.js';
const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || 'dk-academy-backend';
const OTLP_ENDPOINT = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim();
const MAX_PENDING_SPANS = 200;
const pendingSpans = [];
let flushTimer = null;
export const parseTraceparent = (header) => {
    const raw = Array.isArray(header) ? header[0] : header;
    if (!raw || typeof raw !== 'string')
        return null;
    const match = TRACEPARENT_REGEX.exec(raw.trim());
    if (!match)
        return null;
    const [, traceId, parentSpanId, flags] = match;
    if (traceId === '00000000000000000000000000000000' || parentSpanId === '0000000000000000') {
        return null;
    }
    return {
        traceId: traceId.toLowerCase(),
        parentSpanId: parentSpanId.toLowerCase(),
        flags: flags.toLowerCase()
    };
};
const flushSpansToOtlp = async () => {
    if (!OTLP_ENDPOINT || pendingSpans.length === 0)
        return;
    const batch = pendingSpans.splice(0, 50);
    const url = OTLP_ENDPOINT.endsWith('/v1/traces')
        ? OTLP_ENDPOINT
        : `${OTLP_ENDPOINT.replace(/\/+$/, '')}/v1/traces`;
    const payload = {
        resourceSpans: [
            {
                resource: {
                    attributes: [
                        { key: 'service.name', value: { stringValue: SERVICE_NAME } },
                        { key: 'service.instance.id', value: { stringValue: String(process.pid) } }
                    ]
                },
                scopeSpans: [
                    {
                        scope: { name: 'dk-academy-http-tracer', version: '1.0.0' },
                        spans: batch.map((s) => ({
                            traceId: s.traceId,
                            spanId: s.spanId,
                            parentSpanId: s.parentSpanId,
                            name: s.name,
                            kind: 2, // SPAN_KIND_SERVER
                            startTimeUnixNano: s.startTimeUnixNano,
                            endTimeUnixNano: s.endTimeUnixNano,
                            status: { code: s.status.code === 'ERROR' ? 2 : 1 },
                            attributes: Object.entries(s.attributes).map(([key, val]) => ({
                                key,
                                value: typeof val === 'number'
                                    ? { doubleValue: val }
                                    : typeof val === 'boolean'
                                        ? { boolValue: val }
                                        : { stringValue: String(val) }
                            }))
                        }))
                    }
                ]
            }
        ]
    };
    try {
        await fetch(url, {
            method: 'POST',
            signal: AbortSignal.timeout(4000),
            headers: {
                'Content-Type': 'application/json',
                ...(process.env.OTEL_EXPORTER_OTLP_HEADERS_AUTH
                    ? { Authorization: process.env.OTEL_EXPORTER_OTLP_HEADERS_AUTH }
                    : {})
            },
            body: JSON.stringify(payload)
        });
    }
    catch (err) {
        logger.debug({ err: err?.message, droppedSpans: batch.length }, '[OTel] Failed exporting spans to OTLP endpoint');
    }
};
const ensureFlushTimer = () => {
    if (!OTLP_ENDPOINT || flushTimer)
        return;
    flushTimer = setInterval(() => {
        void flushSpansToOtlp();
    }, 5000);
    if (typeof flushTimer.unref === 'function') {
        flushTimer.unref();
    }
};
export const getTracingSummary = () => ({
    enabled: true,
    standard: 'w3c-traceparent',
    serviceName: SERVICE_NAME,
    otlpExportConfigured: Boolean(OTLP_ENDPOINT),
    pendingSpans: pendingSpans.length
});
/**
 * Lightweight OpenTelemetry-compatible HTTP tracing middleware.
 * - Propagates W3C `traceparent` header across services and clients.
 * - Exposes `X-Trace-Id` for instant correlation with structured Pino logs.
 * - Buffers & exports OTLP/HTTP JSON spans when `OTEL_EXPORTER_OTLP_ENDPOINT` is configured.
 */
export const tracingMiddleware = (req, res, next) => {
    const incoming = parseTraceparent(req.headers.traceparent);
    const traceId = incoming?.traceId || crypto.randomBytes(16).toString('hex');
    const parentSpanId = incoming?.parentSpanId;
    const spanId = crypto.randomBytes(8).toString('hex');
    const flags = incoming?.flags || '01';
    req.traceId = traceId;
    req.spanId = spanId;
    req.parentSpanId = parentSpanId;
    const traceparent = `00-${traceId}-${spanId}-${flags}`;
    res.setHeader('traceparent', traceparent);
    res.setHeader('X-Trace-Id', traceId);
    const startMs = Date.now();
    const startHr = process.hrtime.bigint();
    const startUnixNano = (BigInt(startMs) * 1000000n).toString();
    res.on('finish', () => {
        const url = req.originalUrl || req.url;
        if (url.startsWith('/health') || url.startsWith('/api/v1/health')) {
            return;
        }
        if (!OTLP_ENDPOINT)
            return;
        ensureFlushTimer();
        const durationNs = process.hrtime.bigint() - startHr;
        const durationMs = Number(durationNs) / 1_000_000;
        const endUnixNano = (BigInt(startMs) * 1000000n + durationNs).toString();
        if (pendingSpans.length >= MAX_PENDING_SPANS) {
            pendingSpans.shift();
        }
        pendingSpans.push({
            traceId,
            spanId,
            parentSpanId,
            name: `${req.method} ${req.baseUrl || ''}${req.route?.path || req.path}`,
            kind: 'SERVER',
            startTimeUnixNano: startUnixNano,
            endTimeUnixNano: endUnixNano,
            status: { code: res.statusCode >= 500 ? 'ERROR' : 'OK' },
            attributes: {
                'http.method': req.method,
                'http.target': url.slice(0, 200),
                'http.status_code': res.statusCode,
                'http.duration_ms': Math.round(durationMs * 100) / 100,
                'net.peer.ip': req.ip || ''
            }
        });
    });
    next();
};
