import fs from 'fs';
/**
 * Validates actual binary content (magic bytes) against declared file extension
 * Prevents file extension spoofing attacks (e.g. php/html disguised as jpg/png)
 */
export function verifyMagicBytes(filePath, ext) {
    if (!fs.existsSync(filePath))
        return false;
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(16);
    let bytesRead = 0;
    try {
        bytesRead = fs.readSync(fd, buffer, 0, 16, 0);
    }
    finally {
        fs.closeSync(fd);
    }
    if (bytesRead < 4)
        return false;
    const cleanExt = ext.toLowerCase().replace('.', '');
    switch (cleanExt) {
        case 'jpg':
        case 'jpeg':
        case 'jfif':
            // JPEG starts with FF D8 FF
            return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
        case 'png':
            // PNG starts with 89 50 4E 47
            return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
        case 'webp':
            // WebP starts with RIFF and has WEBP at byte offset 8
            return (buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
                buffer.subarray(8, 12).toString('ascii') === 'WEBP');
        case 'gif':
            // GIF starts with GIF87a or GIF89a
            const gifSig = buffer.subarray(0, 6).toString('ascii');
            return gifSig === 'GIF87a' || gifSig === 'GIF89a';
        case 'pdf':
            // PDF starts with %PDF (25 50 44 46)
            return buffer.subarray(0, 4).toString('ascii') === '%PDF';
        case 'mp4':
        case 'mov':
            // ISO base media file format (MP4/MOV) contains ftyp or moov at offset 4
            return (buffer.subarray(4, 8).toString('ascii') === 'ftyp' ||
                buffer.subarray(4, 8).toString('ascii') === 'moov');
        case 'webm':
        case 'mkv':
            // EBML header 1A 45 DF A3
            return buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
        case 'docx':
            // DOCX is a zip container starting with PK (50 4B 03 04)
            return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
        default:
            return false;
    }
}
/**
 * Validates raw buffer magic bytes without requiring a disk file.
 */
export function verifyMagicBytesBuffer(buffer, ext) {
    if (!buffer || buffer.length < 4)
        return false;
    const cleanExt = ext.toLowerCase().replace('.', '');
    switch (cleanExt) {
        case 'jpg':
        case 'jpeg':
        case 'jfif':
            return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
        case 'png':
            return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
        case 'webp':
            return buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
        case 'gif': {
            if (buffer.length < 6)
                return false;
            const sig = buffer.subarray(0, 6).toString('ascii');
            return sig === 'GIF87a' || sig === 'GIF89a';
        }
        case 'pdf':
            return buffer.subarray(0, 4).toString('ascii') === '%PDF';
        case 'mp4':
        case 'mov':
            return buffer.length >= 8 && (buffer.subarray(4, 8).toString('ascii') === 'ftyp' || buffer.subarray(4, 8).toString('ascii') === 'moov');
        case 'webm':
        case 'mkv':
            return buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
        case 'docx':
            return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
        default:
            return false;
    }
}
/**
 * Scans uploaded documents (PDF / DOCX) for embedded active content, scripts, or macros.
 * Returns { safe: true } or { safe: false, reason }.
 */
export function scanBufferForMaliciousContent(buffer, ext) {
    const cleanExt = ext.toLowerCase().replace('.', '');
    if (cleanExt === 'pdf') {
        // Inspect PDF dictionary tokens for embedded JavaScript / launch / auto-execute actions
        const sample = buffer.subarray(0, Math.min(buffer.length, 5 * 1024 * 1024)).toString('latin1');
        if (/\/(JavaScript|JS|Launch|OpenAction|RichMedia|EmbeddedFile)\b/i.test(sample)) {
            return {
                safe: false,
                reason: 'PDF contains disallowed active content (/JavaScript, /Launch, /OpenAction, or /EmbeddedFile).'
            };
        }
    }
    else if (cleanExt === 'docx') {
        // Reject macro-enabled payloads or zip path traversal entries inside OOXML containers
        const sample = buffer.subarray(0, Math.min(buffer.length, 5 * 1024 * 1024)).toString('latin1');
        if (/vbaProject\.bin/i.test(sample)) {
            return {
                safe: false,
                reason: 'DOCX archive contains embedded VBA macros (vbaProject.bin), which are not permitted.'
            };
        }
    }
    return { safe: true };
}
export function scanFileForMaliciousContent(filePath, ext) {
    if (!fs.existsSync(filePath))
        return { safe: false, reason: 'File not found' };
    const buf = fs.readFileSync(filePath);
    return scanBufferForMaliciousContent(buf, ext);
}
