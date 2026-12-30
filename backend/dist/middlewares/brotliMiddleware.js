import zlib from 'zlib';
const COMPRESSIBLE_CONTENT_TYPE_RE = /^(text\/|application\/(json|javascript|xml|xhtml\+xml|rss\+xml|atom\+xml|manifest\+json|ld\+json)|image\/svg\+xml)/i;
const DEFAULT_THRESHOLD_BYTES = 1024;
const DEFAULT_QUALITY = 4; // Fast dynamic Brotli compression (optimal latency vs ratio for APIs & HTML)
/**
 * Production Brotli (br) HTTP compression middleware using Node's built-in `zlib`.
 * - Activates only when the client sends `Accept-Encoding: br`.
 * - Skips small responses (< 1 KB), SSE streams, HEAD/204/304, and already-compressed assets.
 * - Falls back cleanly to gzip/deflate (`compression` middleware) when Brotli is not accepted.
 */
export function brotliMiddleware(options) {
    const threshold = options?.threshold ?? DEFAULT_THRESHOLD_BYTES;
    const quality = Math.max(0, Math.min(11, options?.quality ?? DEFAULT_QUALITY));
    return (req, res, next) => {
        if (req.method === 'HEAD')
            return next();
        if (req.headers['x-no-compression'])
            return next();
        const acceptEncoding = String(req.headers['accept-encoding'] || '');
        if (!/\bbr\b/i.test(acceptEncoding)) {
            return next();
        }
        const originalWrite = res.write.bind(res);
        const originalEnd = res.end.bind(res);
        let chunks = [];
        let isBypassed = false;
        let decided = false;
        const shouldCompress = () => {
            if (res.headersSent)
                return false;
            if (res.statusCode === 204 || res.statusCode === 304)
                return false;
            if (res.getHeader('Content-Encoding'))
                return false;
            const contentType = String(res.getHeader('Content-Type') || '');
            if (!contentType)
                return false;
            if (contentType.includes('text/event-stream'))
                return false;
            return COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType);
        };
        const flushBypass = () => {
            isBypassed = true;
            for (const c of chunks) {
                originalWrite(c);
            }
            chunks = [];
        };
        res.write = function (chunk, encoding, cb) {
            if (isBypassed) {
                return originalWrite(chunk, encoding, cb);
            }
            if (!decided) {
                decided = true;
                if (!shouldCompress()) {
                    flushBypass();
                    return originalWrite(chunk, encoding, cb);
                }
            }
            if (chunk !== undefined && chunk !== null) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
            }
            if (typeof encoding === 'function')
                encoding();
            else if (typeof cb === 'function')
                cb();
            return true;
        };
        res.end = function (chunk, encoding, cb) {
            if (isBypassed) {
                return originalEnd(chunk, encoding, cb);
            }
            if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined));
            }
            const raw = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
            chunks = [];
            if (raw.length < threshold || !shouldCompress()) {
                if (raw.length > 0) {
                    return originalEnd(raw, cb);
                }
                return originalEnd(undefined, cb);
            }
            zlib.brotliCompress(raw, {
                params: {
                    [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
                    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length
                }
            }, (err, compressed) => {
                if (err || !compressed || compressed.length >= raw.length) {
                    return originalEnd(raw, typeof encoding === 'function' ? encoding : cb);
                }
                res.setHeader('Content-Encoding', 'br');
                res.setHeader('Vary', 'Accept-Encoding');
                res.setHeader('Content-Length', String(compressed.length));
                return originalEnd(compressed, typeof encoding === 'function' ? encoding : cb);
            });
            return res;
        };
        next();
    };
}
