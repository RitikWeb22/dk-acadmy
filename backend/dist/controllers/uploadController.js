import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { cloudinary } from '../config/cloudinary.js';
import { env } from '../config/env.js';
import { verifyMagicBytes, verifyMagicBytesBuffer, scanFileForMaliciousContent, scanBufferForMaliciousContent } from '../utils/fileValidation.js';
import { logger } from '../config/logger.js';
import { toOptimizedWebpUrl } from '../utils/imageOptimizer.js';
/**
 * Upload single media asset (image, video, document)
 * Accepts either:
 *  1. Multipart form file via multer (req.file)
 *  2. JSON body with base64 data URI or remote URL (req.body.file)
 */
export const uploadMedia = async (req, res) => {
    try {
        const uploadedFile = req.file;
        const { file, folder, resource_type } = req.body || {};
        // -------------------------------------------------------------
        // CASE 1: Multipart File Upload (req.file)
        // -------------------------------------------------------------
        if (uploadedFile) {
            const ext = path.extname(uploadedFile.path).toLowerCase();
            // Magic bytes verification to detect extension spoofing
            if (!verifyMagicBytes(uploadedFile.path, ext)) {
                if (fs.existsSync(uploadedFile.path)) {
                    fs.unlinkSync(uploadedFile.path);
                }
                res.status(400).json({
                    success: false,
                    message: `Security Alert: File signature (magic bytes) does not match declared extension (${ext}). Upload rejected.`
                });
                return;
            }
            // Active-content / macro threat scanning for PDF and DOCX uploads
            const threatScan = scanFileForMaliciousContent(uploadedFile.path, ext);
            if (!threatScan.safe) {
                if (fs.existsSync(uploadedFile.path)) {
                    fs.unlinkSync(uploadedFile.path);
                }
                res.status(400).json({
                    success: false,
                    message: `Security Alert: ${threatScan.reason || 'Malicious content detected in uploaded file.'}`
                });
                return;
            }
            const mime = uploadedFile.mimetype || '';
            const isPdf = ext === '.pdf' || mime === 'application/pdf' || Boolean(uploadedFile.originalname?.toLowerCase().endsWith('.pdf'));
            const isVideo = mime.startsWith('video/') || /\.(mp4|mkv|mov|webm)$/i.test(uploadedFile.filename);
            const isImage = mime.startsWith('image/') || /\.(jpg|jpeg|jfif|png|webp|gif)$/i.test(uploadedFile.filename);
            const mediaType = isPdf ? 'raw' : isVideo ? 'video' : isImage ? 'image' : 'raw';
            // -------------------------------------------------------------
            // PDF DOCUMENTS: Store locally on server to avoid Cloudinary PDF policy blocks
            // Cloudinary accounts block direct delivery of raw/image PDF files by default (403 Forbidden).
            // Storing in public/uploads guarantees 100% reliable viewing & downloading in all browsers.
            // -------------------------------------------------------------
            if (isPdf) {
                // Resolve canonical backend/public/uploads directory asynchronously (handles spaces in path & avoids nested dirs)
                const __ctrlDir = path.dirname(fileURLToPath(import.meta.url));
                const canonicalUploadsDir = path.resolve(__ctrlDir, '../../public/uploads');
                await fs.promises.mkdir(canonicalUploadsDir, { recursive: true });
                const filename = `syllabus-${crypto.randomUUID()}.pdf`;
                const destPath = path.join(canonicalUploadsDir, filename);
                await fs.promises.copyFile(uploadedFile.path, destPath);
                await fs.promises.unlink(uploadedFile.path).catch(() => { });
                const finalUrl = `/uploads/${filename}`;
                res.status(200).json({
                    success: true,
                    message: 'PDF Document uploaded and stored successfully in Media Vault',
                    url: finalUrl,
                    public_id: filename,
                    format: 'pdf',
                    resourceType: 'raw',
                    bytes: uploadedFile.size,
                    originalName: uploadedFile.originalname,
                    storage: 'local'
                });
                return;
            }
            const safeFolderMultipart = typeof folder === 'string' && /^[a-zA-Z0-9_\-\/]{1,64}$/.test(folder.trim()) && !folder.includes('..')
                ? folder.trim()
                : 'dk-academy';
            const allowedResourceTypesMultipart = new Set(['image', 'raw', 'video', 'auto']);
            const safeResourceTypeMultipart = typeof resource_type === 'string' && allowedResourceTypesMultipart.has(resource_type)
                ? resource_type
                : isVideo
                    ? 'video'
                    : isImage
                        ? 'image'
                        : 'auto';
            const uploadOptions = {
                folder: safeFolderMultipart,
                resource_type: safeResourceTypeMultipart,
                ...(isImage ? { format: 'webp', quality: 'auto:good' } : {})
            };
            try {
                const result = await cloudinary.uploader.upload(uploadedFile.path, uploadOptions);
                // Ensure safe deliverable URL for PDF files and optimized WebP URL for images
                let finalUrl = result.secure_url || result.url;
                if (isPdf && finalUrl && finalUrl.includes('/image/upload/') && !finalUrl.includes('fl_attachment')) {
                    finalUrl = finalUrl.replace('/image/upload/', '/image/upload/fl_attachment/');
                }
                else if (isImage && finalUrl) {
                    finalUrl = toOptimizedWebpUrl(finalUrl);
                }
                // Clean up temporary local disk file after successful Cloudinary upload
                try {
                    if (fs.existsSync(uploadedFile.path)) {
                        fs.unlinkSync(uploadedFile.path);
                    }
                }
                catch (unlinkErr) {
                    logger.warn({ err: unlinkErr?.message || unlinkErr }, '[Upload Cleanup Error]');
                }
                res.status(200).json({
                    success: true,
                    message: `${isPdf ? 'PDF Document' : isVideo ? 'Video' : 'Image'} uploaded successfully to Cloudinary Media Vault`,
                    url: finalUrl,
                    webpUrl: isImage ? finalUrl : undefined,
                    public_id: result.public_id,
                    format: result.format || (isPdf ? 'pdf' : isImage ? 'webp' : undefined),
                    resourceType: result.resource_type || mediaType,
                    width: result.width,
                    height: result.height,
                    duration: result.duration,
                    bytes: result.bytes || uploadedFile.size,
                    originalName: uploadedFile.originalname,
                    storage: 'cloudinary'
                });
                return;
            }
            catch (cloudErr) {
                const hasCloudinaryConfig = Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);
                if (hasCloudinaryConfig && isImage) {
                    logger.error({ err: cloudErr?.message || cloudErr }, '[Cloudinary Image Upload Error]');
                    try {
                        if (fs.existsSync(uploadedFile.path)) {
                            fs.unlinkSync(uploadedFile.path);
                        }
                    }
                    catch { }
                    res.status(502).json({
                        success: false,
                        message: `Cloudinary image upload failed: ${cloudErr?.message || 'Unknown error'}`
                    });
                    return;
                }
                logger.warn({ err: cloudErr?.message }, '[Cloudinary Notice] Falling back to local static storage');
                // Use root-relative URL so it works seamlessly over HTTP/HTTPS, localhost, and custom domains without Mixed Content blocks
                const fileUrl = `/uploads/${uploadedFile.filename}`;
                res.status(200).json({
                    success: true,
                    message: `${isVideo ? 'Video' : 'Image'} uploaded successfully (Local Media Vault Storage)`,
                    url: fileUrl,
                    public_id: uploadedFile.filename,
                    format: path.extname(uploadedFile.originalname).replace('.', ''),
                    resourceType: mediaType,
                    bytes: uploadedFile.size,
                    originalName: uploadedFile.originalname,
                    storage: 'local'
                });
                return;
            }
        }
        // -------------------------------------------------------------
        // CASE 2: Base64 / Remote URL (req.body.file)
        // -------------------------------------------------------------
        if (!file || typeof file !== 'string') {
            res.status(400).json({
                success: false,
                message: 'Please provide a file to upload (via form-data file or base64 file string).'
            });
            return;
        }
        // Security (H-10): Strictly validate data URI MIME types (block text/html, image/svg+xml, etc.) and public HTTPS URLs
        const ALLOWED_DATA_URI_MIMES = new Set([
            'image/png',
            'image/jpeg',
            'image/jpg',
            'image/webp',
            'image/gif',
            'application/pdf',
            'video/mp4',
            'video/webm'
        ]);
        const isDataUri = file.startsWith('data:');
        if (isDataUri) {
            const mimeMatch = /^data:([a-zA-Z0-9.+\/-]+);base64,(.+)$/i.exec(file);
            const declaredMime = mimeMatch?.[1]?.toLowerCase() || '';
            if (!ALLOWED_DATA_URI_MIMES.has(declaredMime)) {
                res.status(400).json({
                    success: false,
                    message: `Disallowed data URI media type (${declaredMime || 'unknown'}). Only PNG, JPEG, WEBP, GIF, PDF, MP4, and WEBM are permitted.`
                });
                return;
            }
            const rawBuf = Buffer.from(mimeMatch[2], 'base64');
            if (rawBuf.length > 25 * 1024 * 1024) {
                res.status(413).json({ success: false, message: 'Decoded upload payload exceeds 25MB limit.' });
                return;
            }
            const extMap = {
                'image/png': 'png',
                'image/jpeg': 'jpg',
                'image/jpg': 'jpg',
                'image/webp': 'webp',
                'image/gif': 'gif',
                'application/pdf': 'pdf',
                'video/mp4': 'mp4',
                'video/webm': 'webm'
            };
            const expectedExt = extMap[declaredMime];
            if (!expectedExt || !verifyMagicBytesBuffer(rawBuf, expectedExt)) {
                res.status(400).json({ success: false, message: 'Invalid file signature in base64 payload.' });
                return;
            }
            const scanRes = scanBufferForMaliciousContent(rawBuf, expectedExt);
            if (!scanRes.safe) {
                res.status(400).json({ success: false, message: `Security Alert: ${scanRes.reason}` });
                return;
            }
        }
        else {
            let isSafeHttps = false;
            try {
                const u = new URL(file);
                const h = u.hostname.toLowerCase();
                const isPrivate172 = /^172\.(1[6-9]|2\d|3[0-1])\./.test(h);
                isSafeHttps =
                    u.protocol === 'https:' &&
                        h !== 'localhost' &&
                        h !== '0.0.0.0' &&
                        h !== '::1' &&
                        !h.startsWith('[::1]') &&
                        !h.startsWith('fc') &&
                        !h.startsWith('fd') &&
                        !h.startsWith('fe80') &&
                        !h.startsWith('127.') &&
                        !h.startsWith('10.') &&
                        !h.startsWith('192.168.') &&
                        !h.startsWith('169.254.') &&
                        !isPrivate172;
            }
            catch {
                isSafeHttps = false;
            }
            if (!isSafeHttps) {
                res.status(400).json({
                    success: false,
                    message: 'Invalid file payload: must be a base64 data URI or public HTTPS URL.'
                });
                return;
            }
        }
        const safeFolder = typeof folder === 'string' && /^[a-zA-Z0-9_\-\/]{1,64}$/.test(folder.trim()) && !folder.includes('..')
            ? folder.trim()
            : 'dk-academy';
        const allowedResourceTypes = new Set(['image', 'raw', 'video', 'auto']);
        const safeResourceType = typeof resource_type === 'string' && allowedResourceTypes.has(resource_type)
            ? resource_type
            : 'auto';
        const uploadOptions = {
            folder: safeFolder,
            resource_type: safeResourceType
        };
        try {
            const result = await cloudinary.uploader.upload(file, uploadOptions);
            res.status(200).json({
                success: true,
                message: 'File uploaded successfully to Cloudinary',
                url: result.secure_url,
                public_id: result.public_id,
                format: result.format,
                resourceType: result.resource_type,
                width: result.width,
                height: result.height,
                bytes: result.bytes,
                created_at: result.created_at,
                storage: 'cloudinary'
            });
            return;
        }
        catch (cloudErr) {
            const hasCloudinaryConfig = Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);
            const isBase64Image = typeof file === 'string' && /^data:image\//i.test(file);
            if (hasCloudinaryConfig && isBase64Image) {
                logger.error({ err: cloudErr?.message || cloudErr }, '[Cloudinary Base64 Image Upload Error]');
                res.status(502).json({
                    success: false,
                    message: `Cloudinary image upload failed: ${cloudErr?.message || 'Unknown error'}`
                });
                return;
            }
            logger.warn({ err: cloudErr?.message }, '[Cloudinary Notice] Falling back to persistent local storage');
            // Resilient Fallback: If base64 data URI provided, save to public uploads directory
            if (typeof file === 'string' && file.startsWith('data:')) {
                const matches = file.match(/^data:([A-Za-z0-9\-+\/]+);base64,(.+)$/);
                if (matches && matches.length === 3) {
                    const mimeType = matches[1];
                    const base64Data = matches[2];
                    let ext = 'png';
                    if (mimeType.includes('jpeg') || mimeType.includes('jpg'))
                        ext = 'jpg';
                    else if (mimeType.includes('png'))
                        ext = 'png';
                    else if (mimeType.includes('webp'))
                        ext = 'webp';
                    else if (mimeType.includes('mp4'))
                        ext = 'mp4';
                    else if (mimeType.includes('webm'))
                        ext = 'webm';
                    else if (mimeType.includes('quicktime') || mimeType.includes('mov'))
                        ext = 'mov';
                    else if (mimeType.includes('pdf'))
                        ext = 'pdf';
                    else {
                        res.status(400).json({ success: false, message: 'Unsupported file type for upload' });
                        return;
                    }
                    const isVideo = ext === 'mp4' || ext === 'webm' || ext === 'mov';
                    const filename = `${crypto.randomUUID()}.${ext}`;
                    const __ctrlDirFallback = path.dirname(fileURLToPath(import.meta.url));
                    const uploadsDir = path.resolve(__ctrlDirFallback, '../../public/uploads');
                    await fs.promises.mkdir(uploadsDir, { recursive: true });
                    const filePath = path.join(uploadsDir, filename);
                    if (!path.resolve(filePath).startsWith(uploadsDir + path.sep)) {
                        res.status(400).json({ success: false, message: 'Invalid target path' });
                        return;
                    }
                    await fs.promises.writeFile(filePath, Buffer.from(base64Data, 'base64'));
                    const localThreatScan = scanFileForMaliciousContent(filePath, ext);
                    if (!verifyMagicBytes(filePath, ext) || !localThreatScan.safe) {
                        await fs.promises.unlink(filePath).catch(() => { });
                        res.status(400).json({
                            success: false,
                            message: localThreatScan.safe ? 'Invalid file signature in payload' : `Security Alert: ${localThreatScan.reason}`
                        });
                        return;
                    }
                    // Use root-relative URL to prevent mixed content on HTTPS
                    const fileUrl = `/uploads/${filename}`;
                    res.status(200).json({
                        success: true,
                        message: 'File saved successfully to Local Media Vault',
                        url: fileUrl,
                        public_id: filename,
                        format: ext,
                        resourceType: isVideo ? 'video' : 'image',
                        storage: 'local'
                    });
                    return;
                }
            }
            res.status(500).json({
                success: false,
                message: cloudErr.message || 'Failed to upload asset to Cloudinary or Local Vault'
            });
        }
    }
    catch (error) {
        if (req.file && req.file.path && fs.existsSync(req.file.path)) {
            try {
                fs.unlinkSync(req.file.path);
            }
            catch (cleanupErr) {
                logger.warn({ err: cleanupErr?.message || cleanupErr }, '[Upload Error Cleanup Failure]');
            }
        }
        logger.error({ err: error?.message }, '[Upload Controller Error]');
        res.status(500).json({
            success: false,
            message: error.message || 'Failed to process asset upload'
        });
    }
};
/**
 * Delete media asset from Cloudinary by publicId or local storage
 */
export const deleteMedia = async (req, res) => {
    try {
        const { publicId, storage } = req.body;
        if (!publicId || typeof publicId !== 'string') {
            res.status(400).json({ success: false, message: 'Please provide publicId of the asset' });
            return;
        }
        // Reject path traversal patterns immediately
        if (publicId.includes('..') || path.isAbsolute(publicId)) {
            res.status(400).json({ success: false, message: 'Invalid file path or public ID format' });
            return;
        }
        if (storage === 'local' ||
            publicId.startsWith('dk_') ||
            publicId.startsWith('syllabus-') ||
            /^[0-9a-f-]{36}\./i.test(publicId)) {
            const sanitizedFileName = path.basename(publicId);
            const __ctrlDirDelete = path.dirname(fileURLToPath(import.meta.url));
            const canonicalDeleteDir = path.resolve(__ctrlDirDelete, '../../public/uploads');
            const candidateDirs = [
                canonicalDeleteDir,
                path.resolve(process.cwd(), 'backend', 'public', 'uploads'),
                path.resolve(process.cwd(), 'public', 'uploads'),
                path.resolve(process.cwd(), 'frontend', 'public', 'uploads'),
                path.resolve(process.cwd(), 'frontend', 'dist', 'uploads')
            ];
            for (const baseUploadDir of candidateDirs) {
                const localPath = path.join(baseUploadDir, sanitizedFileName);
                if (path.resolve(localPath).startsWith(baseUploadDir + path.sep) && fs.existsSync(localPath)) {
                    fs.unlinkSync(localPath);
                }
            }
            res.status(200).json({
                success: true,
                message: 'Asset removed from Local Media Vault'
            });
            return;
        }
        const result = await cloudinary.uploader.destroy(publicId);
        res.status(200).json({
            success: true,
            message: 'Asset removed from Cloudinary',
            result
        });
    }
    catch (error) {
        logger.error({ err: error?.message }, '[Cloudinary Destroy Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
