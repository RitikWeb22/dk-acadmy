import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createDistributedRateLimiter } from '../middlewares/securityMiddleware.js';
import { uploadMedia, deleteMedia } from '../controllers/uploadController.js';
import { protect, authorize } from '../middlewares/authMiddleware.js';
const router = Router();
// Distributed Redis rate limiter for file uploads to protect storage infrastructure (fail-closed)
const uploadRateLimiter = createDistributedRateLimiter({
    prefix: 'rl:upload:',
    windowMs: 15 * 60 * 1000,
    max: 50,
    failurePolicy: 'fail-closed',
    message: { success: false, message: 'Too many upload requests, please try again later.' }
});
// Setup disk storage for direct multipart file uploads (resolve canonical uploads dir regardless of cwd or spaces in path)
const __uploadRoutesDir = path.dirname(fileURLToPath(import.meta.url));
const uploadDir = path.resolve(__uploadRoutesDir, '../../public/uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}
// Strictly safe extensions whitelist (.svg and .doc removed for XSS/macro exploit defense)
const ALLOWED_EXTENSIONS = new Set([
    '.jpg', '.jpeg', '.jfif', '.png', '.webp', '.gif',
    '.mp4', '.mov', '.webm', '.mkv',
    '.pdf', '.docx'
]);
const ALLOWED_MIME_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'video/mp4',
    'video/quicktime',
    'video/webm',
    'video/x-matroska',
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);
const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
        try {
            if (!fs.existsSync(uploadDir)) {
                fs.mkdirSync(uploadDir, { recursive: true });
            }
            cb(null, uploadDir);
        }
        catch (err) {
            cb(err, uploadDir);
        }
    },
    filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        // Fully randomized UUID filename (no client-supplied name preserved on disk or URL)
        cb(null, `${crypto.randomUUID()}${ext}`);
    }
});
const upload = multer({
    storage,
    limits: {
        fileSize: 100 * 1024 * 1024 // 100MB limit
    },
    fileFilter: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        const mime = file.mimetype.toLowerCase();
        // 1. Whitelist extension check
        if (!ALLOWED_EXTENSIONS.has(ext)) {
            return cb(new Error(`Security Alert: Unsupported or unsafe file type (${ext}). Only standard images, videos, docx, and PDFs are permitted.`));
        }
        // 2. Whitelist MIME check
        if (!ALLOWED_MIME_TYPES.has(mime)) {
            return cb(new Error(`Security Alert: Invalid MIME type (${mime}) for uploaded content.`));
        }
        cb(null, true);
    }
});
// Support both multipart file upload (`file` field) and JSON base64 payload (H-10: Staff/Admin protected)
router.post('/', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'), uploadRateLimiter, upload.single('file'), uploadMedia);
// Delete media asset (Admin & Staff protected)
router.post('/delete', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'), deleteMedia);
// Public view / download route for uploaded files (isolated, non-executable headers)
router.get('/file/:filename', (req, res) => {
    const filename = path.basename(String(req.params.filename || ''));
    if (!filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
        return res.status(400).json({ error: 'Invalid filename' });
    }
    const ext = path.extname(filename).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
        return res.status(403).json({ error: 'File type not permitted for download' });
    }
    const candidateDirs = [
        uploadDir,
        path.resolve(process.cwd(), 'backend', 'public', 'uploads'),
        path.resolve(process.cwd(), 'public', 'uploads'),
        path.resolve(process.cwd(), 'frontend', 'public', 'uploads'),
        path.resolve(process.cwd(), 'frontend', 'dist', 'uploads')
    ];
    for (const dir of candidateDirs) {
        const resolved = path.resolve(dir, filename);
        if (!resolved.startsWith(dir + path.sep))
            continue;
        if (fs.existsSync(resolved)) {
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
            if (ext === '.pdf') {
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
            }
            else if (ext === '.docx') {
                res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
            }
            return res.sendFile(resolved);
        }
    }
    return res.status(404).json({ error: 'File not found' });
});
// Safe PDF proxy / relay (prevents Cloudinary 403 Forbidden or CORS blocks; strictly allowlisted to prevent SSRF)
const ALLOWED_PDF_PROXY_HOSTS = new Set([
    'res.cloudinary.com',
    'drive.google.com',
    'docs.google.com',
    'lh3.googleusercontent.com'
]);
const isAllowedPdfProxyUrl = (rawUrl) => {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:')
            return null;
        const host = parsed.hostname.toLowerCase();
        if (ALLOWED_PDF_PROXY_HOSTS.has(host) ||
            host.endsWith('.cloudinary.com')) {
            return parsed;
        }
        return null;
    }
    catch {
        return null;
    }
};
router.get('/view-pdf', async (req, res) => {
    const targetUrl = String(req.query.url || '').trim();
    let currentUrl = isAllowedPdfProxyUrl(targetUrl);
    if (!currentUrl) {
        return res.status(400).send('Invalid or unauthorized PDF URL parameter');
    }
    try {
        // Security (M-04): Follow redirects manually and validate every Location hop against allowlisted hosts
        let fetchRes = null;
        for (let hop = 0; hop < 4; hop++) {
            fetchRes = await fetch(currentUrl.toString(), {
                signal: AbortSignal.timeout(15000),
                redirect: 'manual'
            });
            if (fetchRes.status >= 300 && fetchRes.status < 400) {
                const location = fetchRes.headers.get('location');
                if (!location) {
                    return res.status(502).send('Invalid redirect response from upstream PDF host');
                }
                const resolvedNext = new URL(location, currentUrl).toString();
                const validatedNext = isAllowedPdfProxyUrl(resolvedNext);
                if (!validatedNext) {
                    return res.status(403).send('Blocked redirect to unauthorized host');
                }
                currentUrl = validatedNext;
                continue;
            }
            break;
        }
        if (!fetchRes || !fetchRes.ok) {
            const code = fetchRes?.status || 502;
            return res.status(code >= 400 ? code : 502).send(`Failed to fetch external PDF (HTTP ${code})`);
        }
        const contentLength = Number(fetchRes.headers.get('content-length') || 0);
        if (contentLength > 25 * 1024 * 1024) {
            return res.status(413).send('PDF exceeds 25MB relay limit');
        }
        const buf = Buffer.from(await fetchRes.arrayBuffer());
        if (buf.length > 25 * 1024 * 1024) {
            return res.status(413).send('PDF exceeds 25MB relay limit');
        }
        if (buf.subarray(0, 4).toString('ascii') !== '%PDF') {
            return res.status(415).send('Target resource is not a valid PDF document');
        }
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(buf);
    }
    catch (err) {
        return res.status(500).send('PDF Relay error');
    }
});
export default router;
