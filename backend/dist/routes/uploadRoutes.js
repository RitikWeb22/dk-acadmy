import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { uploadMedia, deleteMedia } from '../controllers/uploadController.js';
import { protect, authorize } from '../middlewares/authMiddleware.js';
const router = Router();
// Rate limiter for file uploads to protect storage infrastructure
const uploadRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 50,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many upload requests, please try again later.' }
});
// Setup disk storage for direct multipart file uploads (image and video)
const candidateUploadDirs = [
    path.resolve(process.cwd(), 'backend', 'public', 'uploads'),
    path.resolve(process.cwd(), 'public', 'uploads')
];
for (const dir of candidateUploadDirs) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}
const uploadDir = fs.existsSync(candidateUploadDirs[0]) ? candidateUploadDirs[0] : candidateUploadDirs[1];
// Strictly safe extensions whitelist (.svg and .doc removed for XSS/macro exploit defense)
const ALLOWED_EXTENSIONS = new Set([
    '.jpg', '.jpeg', '.png', '.webp', '.gif',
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
        cb(null, uploadDir);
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
// Public view / download route for uploaded files (serves PDFs inline with zero 403 blocks)
router.get('/file/:filename', (req, res) => {
    const filename = path.basename(req.params.filename);
    const possiblePaths = [
        path.join(process.cwd(), 'backend', 'public', 'uploads', filename),
        path.join(process.cwd(), 'public', 'uploads', filename),
        path.join(process.cwd(), 'frontend', 'public', 'uploads', filename),
        path.join(process.cwd(), 'frontend', 'dist', 'uploads', filename)
    ];
    for (const p of possiblePaths) {
        if (fs.existsSync(p)) {
            if (filename.toLowerCase().endsWith('.pdf')) {
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', 'inline; filename="' + filename + '"');
            }
            res.setHeader('Access-Control-Allow-Origin', '*');
            return res.sendFile(p);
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
