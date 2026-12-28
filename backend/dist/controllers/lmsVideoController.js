import mongoose from 'mongoose';
import { Video } from '../models/Video.js';
import { Course } from '../models/Course.js';
import { WatchProgress } from '../models/WatchProgress.js';
import { PlaybackSession } from '../models/PlaybackSession.js';
import { User } from '../models/User.js';
import { Order } from '../models/Order.js';
import { Doubt } from '../models/Doubt.js';
import { TestSubmission } from '../models/TestSubmission.js';
import { LiveSession } from '../models/LiveSession.js';
import { FreeLecture } from '../models/FreeLecture.js';
import { CMSConfig } from '../models/CMS.js';
import { Certificate } from '../models/Certificate.js';
import { BatchAnnouncement } from '../models/BatchAnnouncement.js';
import { broadcastAnnouncement, getIO } from '../sockets/socket.js';
import { videoTranscodeService } from '../services/videoTranscodeService.js';
import path from 'path';
import fs from 'fs';
import { Readable } from 'stream';
import crypto from 'crypto';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { signHlsPlaybackToken, verifyHlsPlaybackToken } from '../utils/jwt.js';
import { logger } from '../config/logger.js';
const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']);
// Input validation schemas using zod
export const uploadMetadataSchema = z.object({
    courseId: z.string().min(1, 'Course ID is required'),
    sectionId: z.string().optional(),
    lectureId: z.string().optional(),
    title: z.string().min(2, 'Title must be at least 2 characters'),
    description: z.string().optional(),
    isFreePreview: z.preprocess((val) => val === 'true' || val === true, z.boolean()).optional(),
    notesPdfUrl: z.string().optional()
});
export const uploadChunkBodySchema = z
    .object({
    uploadId: z
        .string()
        .trim()
        .min(3, 'uploadId is required')
        .max(128, 'uploadId exceeds maximum length')
        .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid uploadId format'),
    chunkIndex: z.coerce.number().int().min(0, 'chunkIndex must be >= 0'),
    totalChunks: z.coerce.number().int().min(1, 'totalChunks must be >= 1').max(10000, 'totalChunks exceeds limit'),
    originalName: z.string().trim().min(1).max(255).optional(),
    metadataStr: z.string().max(16384, 'metadataStr exceeds 16KB limit').optional()
})
    .refine((val) => val.chunkIndex < val.totalChunks, {
    message: 'chunkIndex must be strictly less than totalChunks',
    path: ['chunkIndex']
});
export const uploadChunkMetadataSchema = z.object({
    courseId: z.string().trim().min(1, 'Course ID is required').max(128),
    sectionId: z.string().trim().max(128).optional(),
    lectureId: z.string().trim().max(128).optional(),
    title: z.string().trim().min(2, 'Title must be at least 2 characters').max(240).optional(),
    description: z.string().max(5000).optional(),
    isFreePreview: z.preprocess((val) => val === 'true' || val === true, z.boolean()).optional(),
    notesPdfUrl: z.string().trim().max(1024).optional()
});
export const playbackTokenSchema = z.object({
    courseId: z.string().min(1, 'Course ID is required'),
    lectureId: z.string().min(1, 'Lecture ID is required'),
    videoId: z.string().optional(),
    deviceFingerprint: z.string().min(1, 'Device fingerprint is required')
});
export const watchProgressSchema = z.object({
    courseId: z.string().min(1),
    lectureId: z.string().min(1),
    videoId: z.string().optional(),
    positionSeconds: z.number().finite().min(0),
    durationSeconds: z.number().finite().min(0)
});
const toISTDateKey = (rawDate) => {
    if (!rawDate)
        return null;
    const dt = new Date(rawDate);
    if (Number.isNaN(dt.getTime()))
        return null;
    // Shift by +5h30m (IST) before slicing YYYY-MM-DD
    const istMs = dt.getTime() + 5.5 * 60 * 60 * 1000;
    return new Date(istMs).toISOString().slice(0, 10);
};
const formatISTRangeLabel = (startKey, endKey) => {
    const s = new Date(`${startKey}T00:00:00Z`);
    const e = new Date(`${endKey}T00:00:00Z`);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()))
        return '';
    const fmt = (d) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    return `${fmt(s)} – ${fmt(e)}`;
};
export const lectureNotesSchema = z.object({
    courseId: z.string().min(1),
    lectureId: z.string().min(1),
    notes: z.string().max(50000, 'Notes exceed maximum length')
});
/**
 * Checks whether a student has reached the required completion threshold for a course
 * and immediately issues a permanent Certificate in MongoDB with that exact completion date.
 * Uses $setOnInsert so `issuedAt` and `certificateId` NEVER change once issued.
 */
async function maybeIssueCertificateForStudent(params) {
    try {
        const { userId, studentName, courseIdOrSlug } = params;
        const isOid = mongoose.Types.ObjectId.isValid(courseIdOrSlug);
        const course = await Course.findOne(isOid
            ? { $or: [{ _id: courseIdOrSlug }, { slug: courseIdOrSlug }, { id: courseIdOrSlug }] }
            : { $or: [{ slug: courseIdOrSlug }, { id: courseIdOrSlug }] })
            .select('_id slug id title instructor leadFaculty curriculumSections curriculumSubjects certificateConfig')
            .lean();
        if (!course)
            return null;
        const rawCert = course.certificateConfig || {};
        if (rawCert.enabled === false)
            return null;
        const cId = String(course._id);
        const cSlug = String(course.slug || course.id || cId);
        // If certificate already exists, return its permanent ID & original completion date untouched
        // (Auto-upgrade any legacy slug-based ID like DKA-2026-FREE-XXXX to a proper unique crypto ID)
        const existing = await Certificate.findOne({ userId, courseId: cId })
            .select('certificateId issuedAt')
            .lean();
        if (existing) {
            let validId = String(existing.certificateId || '').toUpperCase();
            const isLegacySlugId = /^DKA-\d{4}-[A-Z0-9]{1,6}-[A-Z0-9]{4}$/.test(validId) || validId.includes('FREE');
            if (isLegacySlugId) {
                const certYear = new Date(existing.issuedAt || Date.now()).getFullYear();
                const freshUniqueId = `DKA-${certYear}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
                const updatedCert = await Certificate.findOneAndUpdate({ _id: existing._id }, { $set: { certificateId: freshUniqueId } }, { new: true })
                    .select('certificateId')
                    .lean()
                    .catch(() => null);
                if (updatedCert?.certificateId)
                    validId = updatedCert.certificateId;
            }
            return {
                certificateId: validId,
                issuedAt: new Date(existing.issuedAt).toISOString(),
                newlyIssued: false
            };
        }
        // Collect lecture + MCQ weights so videos (40 pts) AND MCQs (10 pts) count identically to LMS
        const lecturePoints = new Map();
        let totalPossible = 0;
        const collect = (lecs) => {
            (lecs || []).forEach((l) => {
                const lid = String(l.id || l._id || '');
                const pts = Math.max(1, Number(l.points) || 40);
                if (lid && !lecturePoints.has(lid)) {
                    lecturePoints.set(lid, pts);
                    totalPossible += pts;
                }
                if (Array.isArray(l.mcqs)) {
                    l.mcqs.forEach((m, mIdx) => {
                        const mid = String(m.id || `${lid}-mcq-${mIdx}`);
                        const mPts = Math.max(1, Number(m.points) || 10);
                        if (mid && !lecturePoints.has(mid)) {
                            lecturePoints.set(mid, mPts);
                            totalPossible += mPts;
                        }
                    });
                }
            });
        };
        if (Array.isArray(course.curriculumSections) && course.curriculumSections.length > 0) {
            course.curriculumSections.forEach((s) => collect(s.lectures));
        }
        else if (Array.isArray(course.curriculumSubjects)) {
            course.curriculumSubjects.forEach((subj) => {
                (subj.units || []).forEach((u) => {
                    (u.chapters || []).forEach((ch) => collect(ch.lectures));
                });
            });
        }
        if (totalPossible <= 0)
            return null;
        const candidateIds = Array.from(new Set([cId, cSlug, ...(course.id ? [String(course.id)] : [])]));
        const progressRows = await WatchProgress.find({
            studentId: userId,
            courseId: { $in: candidateIds }
        })
            .select('lectureId percentageWatched isCompleted')
            .lean();
        const bestByLecture = new Map();
        for (const wp of progressRows) {
            const lid = String(wp.lectureId || '');
            if (!lid)
                continue;
            const pct = Math.max(0, Math.min(100, Number(wp.percentageWatched) || 0));
            const done = Boolean(wp.isCompleted || pct >= 90);
            const prev = bestByLecture.get(lid);
            if (!prev || pct > prev.pct || (done && !prev.done)) {
                bestByLecture.set(lid, { pct: done ? 100 : pct, done });
            }
        }
        let score = 0;
        bestByLecture.forEach((val, lid) => {
            const pts = lecturePoints.get(lid);
            if (pts === undefined)
                return;
            score += val.done ? pts : Math.round((pts * val.pct) / 100);
        });
        const progressPercent = Math.min(100, Number(((score / totalPossible) * 100).toFixed(2)));
        const minPct = Math.max(1, Math.min(100, Number(rawCert.minProgressPercent) || 100));
        if (progressPercent < minPct)
            return null;
        // Issue certificate immediately using today's exact completion timestamp
        const certYear = new Date().getFullYear();
        const uniqueHex = crypto.randomBytes(4).toString('hex').toUpperCase();
        const generatedId = `DKA-${certYear}-${uniqueHex}`;
        const issuedAt = new Date();
        let created = null;
        try {
            created = await Certificate.findOneAndUpdate({ userId, courseId: cId }, {
                $setOnInsert: {
                    certificateId: generatedId,
                    userId,
                    studentName: studentName || 'Student',
                    courseId: cId,
                    courseSlug: cSlug,
                    courseTitle: course.title || 'DK Academy Batch',
                    issuerName: String(rawCert.issuerName || course.leadFaculty?.name || course.instructor || 'Dharmendra Kumar (DK Sir)'),
                    issuerDesignation: String(rawCert.issuerDesignation || 'Founder & Director'),
                    issuedAt,
                    isRevoked: false
                },
                $set: {
                    progressPercent,
                    score,
                    maxScore: totalPossible
                }
            }, { upsert: true, new: true }).lean();
        }
        catch (dupErr) {
            if (dupErr?.code === 11000) {
                created = await Certificate.findOne({ userId, courseId: cId })
                    .select('certificateId issuedAt')
                    .lean();
            }
            else {
                throw dupErr;
            }
        }
        if (!created)
            return null;
        return {
            certificateId: created.certificateId,
            issuedAt: new Date(created.issuedAt).toISOString(),
            newlyIssued: created.certificateId === generatedId
        };
    }
    catch (err) {
        logger.warn({ err: err?.message || err }, '[Certificate Auto-Issue Warning]');
        return null;
    }
}
export const lmsVideoController = {
    // 1. Standard Multipart Upload
    uploadVideo: async (req, res) => {
        try {
            if (!req.file) {
                res.status(400).json({ success: false, message: 'No video file provided' });
                return;
            }
            const parseResult = uploadMetadataSchema.safeParse(req.body);
            if (!parseResult.success) {
                // Remove uploaded file if validation failed
                if (req.file.path && fs.existsSync(req.file.path))
                    fs.unlinkSync(req.file.path);
                res.status(400).json({ success: false, message: parseResult.error.issues[0].message });
                return;
            }
            const metadata = parseResult.data;
            const rawFilePath = req.file.path;
            const videoId = new (await import('mongoose')).default.Types.ObjectId().toString();
            const hlsDir = path.join(process.cwd(), 'storage', 'private', 'hls', videoId);
            const videoDoc = await Video.create({
                _id: videoId,
                title: metadata.title,
                description: metadata.description || '',
                courseId: metadata.courseId,
                sectionId: metadata.sectionId || '',
                lectureId: metadata.lectureId || '',
                uploaderId: req.user?._id,
                rawFileName: req.file.originalname,
                rawFilePath: rawFilePath,
                hlsDirectory: hlsDir,
                masterPlaylistUrl: '',
                durationSeconds: 0,
                fileSizeBytes: req.file.size,
                mimeType: req.file.mimetype,
                status: 'uploading',
                transcodeProgress: 5,
                isFreePreview: metadata.isFreePreview || false,
                notesPdfUrl: metadata.notesPdfUrl || ''
            });
            // Queue background FFmpeg transcoding
            videoTranscodeService.queueTranscode({
                videoId: videoId,
                rawFilePath: rawFilePath,
                outputDir: hlsDir,
                courseId: metadata.courseId,
                lectureId: metadata.lectureId
            });
            res.status(201).json({
                success: true,
                message: 'Video uploaded successfully. HLS background conversion initiated.',
                data: {
                    videoId: videoDoc._id,
                    title: videoDoc.title,
                    status: 'processing',
                    transcodeProgress: 10
                }
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Upload Video Error]');
            res.status(500).json({ success: false, message: error.message || 'Video upload failed' });
        }
    },
    // 2. Resumable Chunked Upload (Tus / Multipart Chunk handler)
    uploadChunk: async (req, res) => {
        const cleanupUploadedChunk = () => {
            if (req.file?.path && fs.existsSync(req.file.path)) {
                try {
                    fs.unlinkSync(req.file.path);
                }
                catch (_) { }
            }
        };
        try {
            const file = req.file;
            if (!file) {
                res.status(400).json({ success: false, message: 'Missing chunk file' });
                return;
            }
            const bodyParsed = uploadChunkBodySchema.safeParse(req.body || {});
            if (!bodyParsed.success) {
                cleanupUploadedChunk();
                res.status(400).json({
                    success: false,
                    message: 'Invalid chunk upload parameters',
                    errors: bodyParsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
                });
                return;
            }
            const { uploadId, chunkIndex: index, totalChunks: total, originalName, metadataStr } = bodyParsed.data;
            const cleanOriginalName = path.basename(originalName || 'video.mp4');
            const requestedExt = path.extname(cleanOriginalName).toLowerCase() || '.mp4';
            if (!ALLOWED_VIDEO_EXTENSIONS.has(requestedExt)) {
                cleanupUploadedChunk();
                res.status(400).json({
                    success: false,
                    message: `Unsupported video file extension: ${requestedExt}`
                });
                return;
            }
            const safeUploadId = uploadId;
            const baseChunkDir = path.resolve(process.cwd(), 'storage', 'private', 'chunks');
            const tempDir = path.join(baseChunkDir, safeUploadId);
            if (!path.resolve(tempDir).startsWith(baseChunkDir + path.sep)) {
                cleanupUploadedChunk();
                res.status(400).json({ success: false, message: 'Invalid chunk directory' });
                return;
            }
            const metaPath = path.join(tempDir, 'meta.json');
            let uploadMetadata = null;
            if (metadataStr !== undefined && metadataStr.trim() !== '') {
                let parsedJson;
                try {
                    parsedJson = JSON.parse(metadataStr);
                }
                catch {
                    cleanupUploadedChunk();
                    res.status(400).json({ success: false, message: 'Invalid metadataStr JSON' });
                    return;
                }
                const metaParsed = uploadChunkMetadataSchema.safeParse(parsedJson);
                if (!metaParsed.success) {
                    cleanupUploadedChunk();
                    res.status(400).json({
                        success: false,
                        message: 'Invalid chunk metadata',
                        errors: metaParsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
                    });
                    return;
                }
                uploadMetadata = metaParsed.data;
            }
            else if (!fs.existsSync(metaPath)) {
                cleanupUploadedChunk();
                res.status(400).json({
                    success: false,
                    message: 'Chunk upload metadata (courseId) is required on initial upload'
                });
                return;
            }
            if (!fs.existsSync(tempDir))
                fs.mkdirSync(tempDir, { recursive: true });
            const chunkFilePath = path.join(tempDir, `chunk_${index}`);
            try {
                fs.renameSync(file.path, chunkFilePath);
            }
            catch (renameErr) {
                if (renameErr?.code === 'EXDEV') {
                    fs.copyFileSync(file.path, chunkFilePath);
                    try {
                        fs.unlinkSync(file.path);
                    }
                    catch (_) { }
                }
                else {
                    throw renameErr;
                }
            }
            if (!fs.existsSync(metaPath) && uploadMetadata) {
                try {
                    fs.writeFileSync(metaPath, JSON.stringify({
                        totalChunks: total,
                        originalName: cleanOriginalName,
                        metadata: uploadMetadata
                    }), 'utf8');
                }
                catch (_) { }
            }
            // Check chunks on disk (shared across cluster worker processes)
            const existingChunks = fs.readdirSync(tempDir).filter((f) => f.startsWith('chunk_'));
            // Check if all chunks have arrived
            if (existingChunks.length >= total) {
                let metaJson = {
                    totalChunks: total,
                    originalName: cleanOriginalName,
                    metadata: uploadMetadata || {}
                };
                try {
                    if (fs.existsSync(metaPath)) {
                        metaJson = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                    }
                }
                catch (_) { }
                const assembledMetaParsed = uploadChunkMetadataSchema.safeParse(metaJson.metadata || {});
                if (!assembledMetaParsed.success) {
                    res.status(400).json({
                        success: false,
                        message: 'Persisted chunk metadata is invalid',
                        errors: assembledMetaParsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
                    });
                    return;
                }
                const uploadState = {
                    totalChunks: total,
                    originalName: path.basename(metaJson.originalName || cleanOriginalName || 'video.mp4'),
                    metadata: assembledMetaParsed.data
                };
                // Reassemble chunks and wait for writeStream flush before transcoding
                const rawDir = path.join(process.cwd(), 'storage', 'private', 'raw-videos');
                if (!fs.existsSync(rawDir))
                    fs.mkdirSync(rawDir, { recursive: true });
                const videoId = new (await import('mongoose')).default.Types.ObjectId().toString();
                const rawExtension = path.extname(path.basename(uploadState.originalName || 'video.mp4')).toLowerCase() || '.mp4';
                const extension = ALLOWED_VIDEO_EXTENSIONS.has(rawExtension) ? rawExtension : '.mp4';
                const finalFilePath = path.join(rawDir, `${videoId}${extension}`);
                const writeStream = fs.createWriteStream(finalFilePath);
                await new Promise((resolve, reject) => {
                    writeStream.on('finish', () => resolve());
                    writeStream.on('error', (err) => reject(err));
                    for (let i = 0; i < total; i++) {
                        const partPath = path.join(tempDir, `chunk_${i}`);
                        if (fs.existsSync(partPath)) {
                            const data = fs.readFileSync(partPath);
                            writeStream.write(data);
                            try {
                                fs.unlinkSync(partPath);
                            }
                            catch (_) { }
                        }
                    }
                    writeStream.end();
                });
                // Cleanup temp chunk dir
                try {
                    if (fs.existsSync(metaPath))
                        fs.unlinkSync(metaPath);
                    fs.rmdirSync(tempDir);
                }
                catch (_) { }
                const stats = fs.statSync(finalFilePath);
                const hlsDir = path.join(process.cwd(), 'storage', 'private', 'hls', videoId);
                const videoDoc = await Video.create({
                    _id: videoId,
                    title: uploadState.metadata.title || uploadState.originalName,
                    description: uploadState.metadata.description || '',
                    courseId: uploadState.metadata.courseId,
                    sectionId: uploadState.metadata.sectionId || '',
                    lectureId: uploadState.metadata.lectureId || '',
                    uploaderId: req.user?._id,
                    rawFileName: uploadState.originalName,
                    rawFilePath: finalFilePath,
                    hlsDirectory: hlsDir,
                    masterPlaylistUrl: '',
                    durationSeconds: 0,
                    fileSizeBytes: stats.size,
                    mimeType: 'video/mp4',
                    status: 'uploading',
                    transcodeProgress: 10,
                    isFreePreview: uploadState.metadata.isFreePreview || false
                });
                // Queue background FFmpeg
                videoTranscodeService.queueTranscode({
                    videoId: videoId,
                    rawFilePath: finalFilePath,
                    outputDir: hlsDir,
                    courseId: uploadState.metadata.courseId,
                    lectureId: uploadState.metadata.lectureId
                });
                res.status(200).json({
                    success: true,
                    completed: true,
                    message: 'All chunks received. Assembled and processing HLS.',
                    data: { videoId }
                });
                return;
            }
            res.status(200).json({
                success: true,
                completed: false,
                chunkReceived: index,
                totalReceived: existingChunks.length,
                totalExpected: total
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Resumable Chunk Upload Error]');
            res.status(500).json({ success: false, message: error.message || 'Chunk upload failed' });
        }
    },
    // 3. Short-Lived Playback Token Generator (Features A, B, D)
    getPlaybackToken: async (req, res) => {
        try {
            const parseResult = playbackTokenSchema.safeParse(req.body);
            if (!parseResult.success) {
                res.status(400).json({ success: false, message: parseResult.error.issues[0].message });
                return;
            }
            const { courseId, lectureId, videoId, deviceFingerprint } = parseResult.data;
            const user = req.user;
            if (!user) {
                res.status(401).json({ success: false, message: 'Authentication required for video playback' });
                return;
            }
            // Feature A: Course-based Access Control
            let hasAccess = false;
            // 1. Check if user is staff/admin/faculty
            const normalizedRole = String(user.role || '').toUpperCase();
            if (['ADMIN', 'SUPER_ADMIN', 'CMS_MANAGER', 'LEAD_MANAGER', 'TEACHER'].includes(normalizedRole)) {
                hasAccess = true;
            }
            // Fetch course by ObjectId or slug safely without Mongoose CastError
            const courseQuery = mongoose.Types.ObjectId.isValid(courseId)
                ? { $or: [{ _id: courseId }, { slug: courseId }] }
                : { slug: courseId };
            const course = await Course.findOne(courseQuery);
            // Check if course is free
            if (course && (course.price === 0 || course.isFree || course.pricing?.isFree)) {
                hasAccess = true;
            }
            // 2. Check if lecture is free preview (support legacy isFree / isPreview flags)
            if (!hasAccess && course) {
                for (const section of course.curriculumSections || []) {
                    const lecture = section.lectures?.find((l) => l.id === lectureId);
                    if (lecture && (lecture.isFreePreview || lecture.isFree || lecture.isPreview)) {
                        hasAccess = true;
                        break;
                    }
                }
            }
            // 3. Check if student is enrolled in the course (match id, _id, slug, or all-access)
            if (!hasAccess && user.enrolledCourses) {
                const enrolled = user.enrolledCourses.some((cId) => {
                    const s = String(cId);
                    return (s === courseId ||
                        s === 'all-access' ||
                        (course && (s === course._id.toString() || (course.slug && s === course.slug))));
                });
                if (enrolled) {
                    hasAccess = true;
                }
            }
            if (!hasAccess) {
                res.status(403).json({
                    success: false,
                    code: 'ENROLLMENT_REQUIRED',
                    message: 'Enrollment required to access this premium lesson'
                });
                return;
            }
            // Feature D: Session and Device Controls (atomic single-query revocation of other devices)
            await PlaybackSession.updateMany({
                studentId: user._id,
                isActive: true,
                revoked: false,
                deviceFingerprint: { $ne: deviceFingerprint }
            }, {
                $set: {
                    isActive: false,
                    revoked: true,
                    revokedReason: 'New playback session started on another device'
                }
            });
            const sessionId = uuidv4();
            await PlaybackSession.create({
                studentId: user._id,
                sessionId,
                deviceFingerprint,
                ipAddress: req.ip,
                userAgent: req.headers['user-agent'] || '',
                currentCourseId: courseId,
                currentLectureId: lectureId,
                isActive: true,
                revoked: false,
                lastHeartbeat: new Date()
            });
            // Feature B: Short-lived Playback Token (15 minutes expiry, scoped to videoId & PlaybackSession)
            const playbackToken = signHlsPlaybackToken({
                studentId: user._id.toString(),
                email: user.email,
                courseId,
                lectureId,
                videoId: videoId || '',
                sessionId
            });
            // Unmasked user email for forensic anti-piracy dynamic watermark (Feature C)
            const watermarkEmail = user.email || user.phone || 'student@dkacademyjee.com';
            res.status(200).json({
                success: true,
                playbackToken,
                sessionId,
                expiresIn: 900, // 15 mins in seconds
                watermark: {
                    text: `${watermarkEmail} • ID: ${user._id.toString().slice(-6).toUpperCase()}`,
                    studentId: user._id.toString()
                }
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Playback Token Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to generate playback token' });
        }
    },
    // 4. Secure Stream Playlist (.m3u8) with Scoped Playback Token Verification
    streamMasterPlaylist: async (req, res) => {
        try {
            const vId = path.basename(String(req.params.videoId));
            const token = req.query.token || (req.headers.authorization?.split(' ')[1]);
            if (!token) {
                res.status(403).json({ success: false, message: 'Forbidden: Missing playback authorization token' });
                return;
            }
            let decoded;
            try {
                decoded = verifyHlsPlaybackToken(token);
            }
            catch {
                res.status(403).json({ success: false, message: 'Forbidden: Playback token expired or invalid' });
                return;
            }
            // Security (C-03): Enforce scoped HLS playback token bound to requested videoId and active PlaybackSession
            if (!decoded?.sessionId ||
                !decoded?.videoId ||
                String(decoded.videoId) !== vId) {
                res.status(403).json({ success: false, message: 'Forbidden: Token is not authorized for this video stream' });
                return;
            }
            const session = await PlaybackSession.findOne({ sessionId: String(decoded.sessionId) });
            if (!session || session.revoked || !session.isActive) {
                res.status(403).json({ success: false, message: 'Session terminated: Please restart playback' });
                return;
            }
            const baseHlsDir = path.resolve(process.cwd(), 'storage', 'private', 'hls');
            const playlistPath = path.join(baseHlsDir, vId, 'master.m3u8');
            if (!path.resolve(playlistPath).startsWith(baseHlsDir + path.sep) || !fs.existsSync(playlistPath)) {
                res.status(404).json({ success: false, message: 'HLS master playlist not found or still processing' });
                return;
            }
            // Read playlist and rewrite variant playlist lines to append token parameter
            let content = fs.readFileSync(playlistPath, 'utf-8');
            const rewritten = content
                .split('\n')
                .map((line) => {
                const trimmed = line.trim();
                if (trimmed.endsWith('.m3u8')) {
                    return `${trimmed}?token=${encodeURIComponent(token)}`;
                }
                return line;
            })
                .join('\n');
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.send(rewritten);
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Stream Master Error]');
            res.status(500).json({ success: false, message: 'Streaming failed' });
        }
    },
    // 5. Secure Stream Variant Playlist (e.g., 720p.m3u8, 480p.m3u8, 360p.m3u8)
    streamVariantPlaylist: async (req, res) => {
        try {
            const baseHlsDir = path.resolve(process.cwd(), 'storage', 'private', 'hls');
            const vId = path.basename(String(req.params.videoId));
            const pName = path.basename(String(req.params.playlistName));
            const token = req.query.token || (req.headers.authorization?.split(' ')[1]);
            if (!token) {
                res.status(403).json({ success: false, message: 'Forbidden: Missing playback authorization token' });
                return;
            }
            let decoded;
            try {
                decoded = verifyHlsPlaybackToken(token);
            }
            catch {
                res.status(403).json({ success: false, message: 'Forbidden: Playback token expired or invalid' });
                return;
            }
            if (!decoded?.sessionId ||
                !decoded?.videoId ||
                String(decoded.videoId) !== vId) {
                res.status(403).json({ success: false, message: 'Forbidden: Token is not authorized for this video stream' });
                return;
            }
            const session = await PlaybackSession.findOne({ sessionId: String(decoded.sessionId) });
            if (!session || session.revoked || !session.isActive) {
                res.status(403).json({ success: false, message: 'Session terminated: Please restart playback' });
                return;
            }
            const filePath = path.join(baseHlsDir, vId, pName);
            if (!path.resolve(filePath).startsWith(baseHlsDir + path.sep) || !fs.existsSync(filePath)) {
                res.status(404).json({ success: false, message: 'Variant playlist not found' });
                return;
            }
            // Read and append token to each .ts segment filename so segment fetches are authenticated
            const content = fs.readFileSync(filePath, 'utf-8');
            const rewritten = content
                .split('\n')
                .map((line) => {
                const trimmed = line.trim();
                if (trimmed.endsWith('.ts')) {
                    return `${trimmed}?token=${encodeURIComponent(token)}`;
                }
                return line;
            })
                .join('\n');
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.send(rewritten);
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Stream Variant Error]');
            res.status(500).json({ success: false, message: 'Streaming variant failed' });
        }
    },
    // 6. Secure Stream TS Video Segment (e.g., 720p_001.ts)
    streamSegment: async (req, res) => {
        try {
            const baseHlsDir = path.resolve(process.cwd(), 'storage', 'private', 'hls');
            const vId = path.basename(String(req.params.videoId));
            const sName = path.basename(String(req.params.segmentName));
            const token = req.query.token || (req.headers.authorization?.split(' ')[1]);
            if (!token) {
                res.status(403).json({ success: false, message: 'Forbidden: Missing chunk authorization token' });
                return;
            }
            let decoded;
            try {
                decoded = verifyHlsPlaybackToken(token);
            }
            catch {
                res.status(403).json({ success: false, message: 'Forbidden: Segment authorization expired' });
                return;
            }
            if (!decoded?.sessionId ||
                !decoded?.videoId ||
                String(decoded.videoId) !== vId) {
                res.status(403).json({ success: false, message: 'Forbidden: Token is not authorized for this video segment' });
                return;
            }
            const session = await PlaybackSession.findOne({ sessionId: String(decoded.sessionId) });
            if (!session || session.revoked || !session.isActive) {
                res.status(403).json({ success: false, message: 'Session terminated: Please restart playback' });
                return;
            }
            const segmentPath = path.join(baseHlsDir, vId, sName);
            if (!path.resolve(segmentPath).startsWith(baseHlsDir + path.sep) || !fs.existsSync(segmentPath)) {
                res.status(404).json({ success: false, message: 'Video segment not found' });
                return;
            }
            res.setHeader('Content-Type', 'video/mp2t');
            res.setHeader('Cache-Control', 'private, max-age=3600');
            const fileStream = fs.createReadStream(segmentPath);
            fileStream.pipe(res);
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Stream Segment Error]');
            res.status(500).json({ success: false, message: 'Failed to stream segment' });
        }
    },
    // 7. Session Heartbeat (Feature D)
    sessionHeartbeat: async (req, res) => {
        try {
            const { sessionId, deviceFingerprint } = req.body;
            if (!sessionId) {
                res.status(400).json({ success: false, message: 'Session ID required' });
                return;
            }
            const session = await PlaybackSession.findOne({ sessionId: String(sessionId) });
            if (!session) {
                res.status(404).json({ success: false, active: false, message: 'Playback session not found' });
                return;
            }
            if (req.user && session.studentId && session.studentId.toString() !== req.user._id.toString()) {
                res.status(403).json({ success: false, message: 'Unauthorized session access' });
                return;
            }
            if (deviceFingerprint &&
                session.deviceFingerprint &&
                String(deviceFingerprint) !== String(session.deviceFingerprint)) {
                res.status(403).json({ success: false, active: false, message: 'Device fingerprint mismatch' });
                return;
            }
            if (session.revoked || !session.isActive) {
                res.status(200).json({
                    success: true,
                    active: false,
                    revoked: true,
                    reason: session.revokedReason || 'Session terminated on this device'
                });
                return;
            }
            session.lastHeartbeat = new Date();
            await session.save();
            res.status(200).json({ success: true, active: true });
        }
        catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    },
    // 8. Learning Progress Update (Feature E)
    updateProgress: async (req, res) => {
        try {
            const user = req.user;
            if (!user) {
                res.status(401).json({ success: false, message: 'Unauthorized' });
                return;
            }
            const parseResult = watchProgressSchema.safeParse(req.body);
            if (!parseResult.success) {
                res.status(400).json({ success: false, message: parseResult.error.issues[0].message });
                return;
            }
            const { courseId, lectureId, videoId, positionSeconds, durationSeconds } = parseResult.data;
            const roleUpper = String(user.role || '').toUpperCase();
            const isStaff = ['ADMIN', 'SUPER_ADMIN', 'CMS_MANAGER', 'LEAD_MANAGER', 'TEACHER', 'DIRECTOR'].includes(roleUpper);
            if (!isStaff) {
                const cQuery = mongoose.Types.ObjectId.isValid(courseId)
                    ? { $or: [{ _id: courseId }, { slug: courseId }] }
                    : { slug: courseId };
                const course = await Course.findOne(cQuery).lean().catch(() => null);
                if (course && Number(course.price) > 0 && !course.isFree) {
                    let enrolled = (user.enrolledCourses || []).some((cId) => String(cId) === courseId || String(cId) === String(course._id) || String(cId) === course.slug || String(cId) === 'all-access');
                    if (!enrolled) {
                        const candidateIds = Array.from(new Set([courseId, String(course._id), String(course.slug || '')].filter(Boolean)));
                        const uEmail = String(user.email || '').trim().toLowerCase();
                        const paidOrder = await Order.findOne({
                            status: 'SUCCESS',
                            courseId: { $in: candidateIds },
                            $or: [{ userId: user._id }, ...(uEmail ? [{ studentEmail: uEmail }] : [])]
                        })
                            .select('_id')
                            .lean()
                            .catch(() => null);
                        enrolled = Boolean(paidOrder);
                    }
                    const isFreeLec = (course.curriculumSections || []).some((sec) => (sec.lectures || []).some((l) => l.id === lectureId && (l.isFreePreview || l.isFree || l.isPreview)));
                    if (!enrolled && !isFreeLec) {
                        res.status(403).json({ success: false, message: 'Enrollment required to update progress for this course' });
                        return;
                    }
                }
            }
            // Reject impossible position payloads (e.g., position vastly exceeding duration)
            if (durationSeconds > 0 && positionSeconds > durationSeconds + 5) {
                res.status(400).json({
                    success: false,
                    message: 'Invalid watch progress: positionSeconds cannot exceed durationSeconds.'
                });
                return;
            }
            // Distinguish MCQ score posts (e.g., `${lid}-mcq-${idx}`, sent as 90-100/100) from real video lectures
            const isMcqItem = /mcq/i.test(lectureId);
            const hasValidVideoDuration = durationSeconds >= 10;
            // Never auto-complete video lectures from zero/tiny placeholder durations (e.g. 0/0, 1/1 metadata glitches)
            const percentage = durationSeconds > 0 && (isMcqItem || hasValidVideoDuration)
                ? Math.min(100, Math.round((positionSeconds / durationSeconds) * 100))
                : 0;
            const isCompletedNow = (isMcqItem || hasValidVideoDuration) && percentage >= 90;
            // Preserve completed status and completedAt when a student rewatches a finished lecture
            const existingProgress = await WatchProgress.findOne({
                studentId: user._id,
                courseId,
                lectureId
            })
                .select('isCompleted completedAt percentageWatched')
                .lean();
            const keepCompleted = Boolean(existingProgress?.isCompleted || isCompletedNow);
            const bestPercentage = Math.max(Number(existingProgress?.percentageWatched || 0), percentage);
            const now = new Date();
            const todayKey = toISTDateKey(now) || now.toISOString().slice(0, 10);
            const hasMeaningfulActivity = isMcqItem ? positionSeconds > 0 : positionSeconds >= 5;
            const updateOps = {
                $set: {
                    videoId: videoId || undefined,
                    lastPositionSeconds: positionSeconds,
                    totalDurationSeconds: durationSeconds,
                    percentageWatched: bestPercentage,
                    isCompleted: keepCompleted,
                    lastWatchedAt: now,
                    ...(isCompletedNow && !existingProgress?.completedAt ? { completedAt: now } : {})
                }
            };
            // Do not inflate watch counts or heatmap streaks on 0s / sub-5s idle pings
            if (hasMeaningfulActivity) {
                updateOps.$addToSet = { activityDates: todayKey };
                updateOps.$inc = { watchHistoryCount: 1 };
            }
            const progress = await WatchProgress.findOneAndUpdate({ studentId: user._id, courseId, lectureId }, updateOps, { upsert: true, returnDocument: 'after' });
            // Immediately issue Certificate with today's exact completion date once threshold is crossed
            let issuedCertificate = null;
            if (keepCompleted) {
                issuedCertificate = await maybeIssueCertificateForStudent({
                    userId: user._id,
                    studentName: user.name || 'Student',
                    courseIdOrSlug: courseId
                });
            }
            // Notify the student & any open Batch Dashboard tabs in real time (no PII broadcast globally)
            if (hasMeaningfulActivity || isCompletedNow) {
                try {
                    const io = getIO();
                    io.to(`user:${String(user._id)}`).emit('progress:updated', {
                        courseId,
                        lectureId,
                        percentageWatched: bestPercentage,
                        isCompleted: keepCompleted,
                        timestamp: Date.now()
                    });
                    io.emit('batch:leaderboard_updated', {
                        courseId,
                        timestamp: Date.now()
                    });
                }
                catch {
                    // Socket server may not be initialized in tests
                }
            }
            res.status(200).json({
                success: true,
                data: progress,
                ...(issuedCertificate
                    ? {
                        certificateUnlocked: true,
                        certificateId: issuedCertificate.certificateId,
                        certificateIssuedAt: issuedCertificate.issuedAt,
                        certificateNewlyIssued: issuedCertificate.newlyIssued
                    }
                    : {})
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Progress Update Error]');
            res.status(500).json({ success: false, message: error.message });
        }
    },
    // 9. Fetch Progress for all Lectures in a Course (Feature E)
    getCourseProgress: async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
            const user = req.user;
            const { courseId } = req.params;
            if (!user) {
                res.status(401).json({ success: false, message: 'Unauthorized' });
                return;
            }
            const cIdStr = String(courseId);
            const cQuery = mongoose.Types.ObjectId.isValid(cIdStr)
                ? { $or: [{ _id: cIdStr }, { slug: cIdStr }] }
                : { slug: cIdStr };
            const course = await Course.findOne(cQuery).select('_id slug price isFree').lean().catch(() => null);
            const roleUpper = String(user.role || '').toUpperCase();
            const isStaff = ['ADMIN', 'SUPER_ADMIN', 'CMS_MANAGER', 'LEAD_MANAGER', 'TEACHER', 'DIRECTOR'].includes(roleUpper);
            if (!isStaff && course && Number(course.price) > 0 && !course.isFree) {
                const enrolled = (user.enrolledCourses || []).some((cId) => String(cId) === cIdStr || String(cId) === String(course._id) || String(cId) === course.slug || String(cId) === 'all-access');
                if (!enrolled) {
                    res.status(403).json({ success: false, message: 'Enrollment required to access progress for this course' });
                    return;
                }
            }
            // Match progress stored under courseId param, canonical ObjectId, or slug
            const candidateCourseIds = Array.from(new Set([cIdStr, course?._id ? String(course._id) : '', course?.slug ? String(course.slug) : ''].filter(Boolean)));
            const progressRecords = await WatchProgress.find({
                studentId: user._id,
                courseId: { $in: candidateCourseIds }
            });
            const progressMap = {};
            progressRecords.forEach((rec) => {
                progressMap[rec.lectureId] = {
                    lastPosition: rec.lastPositionSeconds,
                    duration: rec.totalDurationSeconds,
                    percentage: rec.percentageWatched,
                    isCompleted: rec.isCompleted
                };
            });
            res.status(200).json({ success: true, data: progressMap });
        }
        catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    },
    // 10. List Videos (Admin / Teacher Dashboard)
    getVideos: async (req, res) => {
        try {
            const { courseId } = req.query;
            const filter = {};
            if (typeof courseId === 'string' && courseId)
                filter.courseId = courseId;
            const videos = await Video.find(filter).sort({ createdAt: -1 });
            res.status(200).json({ success: true, count: videos.length, data: videos });
        }
        catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    },
    // 11. Check Video Transcoding Status
    getVideoStatus: async (req, res) => {
        try {
            const id = String(req.params.id || '');
            if (!mongoose.Types.ObjectId.isValid(id)) {
                res.status(400).json({ success: false, message: 'Invalid video ID format' });
                return;
            }
            const video = await Video.findById(id).select('status transcodeProgress durationSeconds masterPlaylistUrl errorMessage');
            if (!video) {
                res.status(404).json({ success: false, message: 'Video not found' });
                return;
            }
            res.status(200).json({ success: true, data: video });
        }
        catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    },
    // 12. Revoke Device Playback Session (Admin API)
    revokeSession: async (req, res) => {
        try {
            const { sessionId, reason } = req.body;
            const session = await PlaybackSession.findOneAndUpdate({ sessionId }, { isActive: false, revoked: true, revokedReason: reason || 'Revoked by admin' }, { returnDocument: 'after' });
            if (!session) {
                res.status(404).json({ success: false, message: 'Session not found' });
                return;
            }
            res.status(200).json({ success: true, message: 'Playback session revoked successfully' });
        }
        catch (error) {
            res.status(500).json({ success: false, message: error.message });
        }
    },
    // 13. Get Student Lecture Notes (MongoDB Persistence)
    getLectureNotes: async (req, res) => {
        try {
            if (!req.user) {
                res.status(401).json({ success: false, message: 'Authentication required' });
                return;
            }
            const courseId = String(req.params.courseId || '');
            const lectureId = String(req.params.lectureId || '');
            if (!courseId || !lectureId) {
                res.status(400).json({ success: false, message: 'Course ID and Lecture ID are required' });
                return;
            }
            const doc = await WatchProgress.findOne({
                studentId: req.user._id,
                courseId,
                lectureId
            }).select('notes notesUpdatedAt');
            res.status(200).json({
                success: true,
                data: {
                    notes: doc?.notes || '',
                    notesUpdatedAt: doc?.notesUpdatedAt || null
                }
            });
        }
        catch (error) {
            res.status(500).json({ success: false, message: error.message || 'Failed to load lecture notes' });
        }
    },
    // 14. Save Student Lecture Notes (MongoDB Persistence)
    saveLectureNotes: async (req, res) => {
        try {
            if (!req.user) {
                res.status(401).json({ success: false, message: 'Authentication required' });
                return;
            }
            const parseResult = lectureNotesSchema.safeParse(req.body);
            if (!parseResult.success) {
                res.status(400).json({ success: false, message: parseResult.error.issues[0].message });
                return;
            }
            const { courseId, lectureId, notes } = parseResult.data;
            const roleUpper = String(req.user.role || '').toUpperCase();
            const isStaff = ['ADMIN', 'SUPER_ADMIN', 'CMS_MANAGER', 'LEAD_MANAGER', 'TEACHER', 'DIRECTOR'].includes(roleUpper);
            if (!isStaff) {
                const cQuery = mongoose.Types.ObjectId.isValid(courseId)
                    ? { $or: [{ _id: courseId }, { slug: courseId }] }
                    : { slug: courseId };
                const course = await Course.findOne(cQuery).lean().catch(() => null);
                if (course && Number(course.price) > 0 && !course.isFree) {
                    const enrolled = (req.user.enrolledCourses || []).some((cId) => String(cId) === courseId || String(cId) === String(course._id) || String(cId) === course.slug || String(cId) === 'all-access');
                    const isFreeLec = (course.curriculumSections || []).some((sec) => (sec.lectures || []).some((l) => l.id === lectureId && (l.isFreePreview || l.isFree || l.isPreview)));
                    if (!enrolled && !isFreeLec) {
                        res.status(403).json({ success: false, message: 'Enrollment required to save notes for this course' });
                        return;
                    }
                }
            }
            const now = new Date();
            await WatchProgress.findOneAndUpdate({ studentId: req.user._id, courseId, lectureId }, {
                $set: { notes, notesUpdatedAt: now },
                $setOnInsert: {
                    lastPositionSeconds: 0,
                    totalDurationSeconds: 0,
                    percentageWatched: 0,
                    isCompleted: false,
                    lastWatchedAt: now,
                    watchHistoryCount: 0
                }
            }, { upsert: true, new: true });
            res.status(200).json({
                success: true,
                data: { notes, notesUpdatedAt: now }
            });
        }
        catch (error) {
            res.status(500).json({ success: false, message: error.message || 'Failed to save lecture notes' });
        }
    },
    // 10. Student Classroom Overview (Enrolled Courses, Real Progress, Notifications & Heatmap)
    getClassroomOverview: async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
            if (!req.user?._id) {
                res.status(401).json({ success: false, message: 'Authentication required' });
                return;
            }
            const userId = req.user._id;
            const userEmail = String(req.user.email || '').trim().toLowerCase();
            const weekOffset = Math.max(0, Math.min(52, Number.parseInt(String(req.query.weekOffset || '0'), 10) || 0));
            // 1. Fetch user's enrolled courses, successful orders, watch progress, doubts, test submissions & classroom settings in parallel
            const [userDoc, orders, watchRecords, studentDoubts, testSubmissions, settingsDoc] = await Promise.all([
                User.findById(userId).select('enrolledCourses name email createdAt').lean(),
                Order.find({
                    status: 'SUCCESS',
                    $or: [
                        { userId },
                        ...(userEmail ? [{ studentEmail: userEmail }] : [])
                    ]
                })
                    .sort({ createdAt: -1 })
                    .lean()
                    .catch(() => []),
                WatchProgress.find({ studentId: userId })
                    .sort({ lastWatchedAt: -1 })
                    .lean()
                    .catch(() => []),
                Doubt.find({
                    $or: [
                        { studentId: userId },
                        ...(userEmail ? [{ studentEmail: userEmail }] : [])
                    ]
                })
                    .sort({ updatedAt: -1 })
                    .limit(30)
                    .lean()
                    .catch(() => []),
                TestSubmission.find({
                    $or: [
                        { userId },
                        ...(userEmail ? [{ studentEmail: userEmail }] : [])
                    ]
                })
                    .sort({ createdAt: -1 })
                    .limit(200)
                    .lean()
                    .catch(() => []),
                CMSConfig.findOne({ key: 'classroom_settings' }).lean().catch(() => null)
            ]);
            // Build map of courseId -> earliest purchase date from real orders
            const purchasedAtMap = new Map();
            const candidateIds = new Set();
            const hasAllAccess = (userDoc?.enrolledCourses || []).some((c) => String(c) === 'all-access');
            for (const c of (userDoc?.enrolledCourses || [])) {
                const key = typeof c === 'string' ? c.trim() : String(c?.courseId || c?.id || c?._id || '').trim();
                if (key && key !== 'all-access')
                    candidateIds.add(key);
            }
            for (const order of orders) {
                const cid = String(order.courseId || '').trim();
                if (cid && cid !== 'general' && cid !== 'all-access') {
                    candidateIds.add(cid);
                    const existing = purchasedAtMap.get(cid);
                    const orderDate = order.createdAt ? new Date(order.createdAt) : new Date();
                    if (!existing || orderDate < existing) {
                        purchasedAtMap.set(cid, orderDate);
                    }
                }
            }
            // Resolve courses from MongoDB
            const idArray = Array.from(candidateIds);
            const objectIds = idArray.filter((id) => mongoose.Types.ObjectId.isValid(id));
            let courseDocs = [];
            if (hasAllAccess) {
                courseDocs = await Course.find({ status: { $nin: ['draft', 'archived'] } })
                    .sort({ createdAt: -1 })
                    .lean();
            }
            else if (idArray.length > 0) {
                courseDocs = await Course.find({
                    $or: [
                        ...(objectIds.length > 0 ? [{ _id: { $in: objectIds } }] : []),
                        { slug: { $in: idArray } },
                        { id: { $in: idArray } }
                    ]
                })
                    .sort({ createdAt: -1 })
                    .lean();
            }
            // Group watch progress by courseId/slug/id
            const progressByCourse = new Map();
            for (const wp of watchRecords) {
                const key = String(wp.courseId || '').trim();
                if (!key)
                    continue;
                if (!progressByCourse.has(key))
                    progressByCourse.set(key, []);
                progressByCourse.get(key).push(wp);
            }
            // Preload FreeLecture aliases for all Course docs in one batched query so WatchProgress written
            // under FreeLecture.id / FreeLecture._id maps cleanly to Course canonical lecture IDs (e.g. `lec-1`).
            const allCourseTrackIds = new Set();
            for (const course of courseDocs) {
                if (course._id)
                    allCourseTrackIds.add(String(course._id));
                if (course.slug)
                    allCourseTrackIds.add(String(course.slug));
                if (course.id)
                    allCourseTrackIds.add(String(course.id));
            }
            const courseFreeAliasesByTrack = new Map();
            if (allCourseTrackIds.size > 0) {
                const courseTrackFreeLecs = await FreeLecture.find({
                    trackId: { $in: Array.from(allCourseTrackIds) }
                })
                    .select('_id id title trackId order')
                    .lean()
                    .catch(() => []);
                for (const fl of courseTrackFreeLecs) {
                    const tid = String(fl.trackId || '').trim();
                    if (!tid)
                        continue;
                    if (!courseFreeAliasesByTrack.has(tid))
                        courseFreeAliasesByTrack.set(tid, []);
                    courseFreeAliasesByTrack.get(tid).push(fl);
                }
            }
            const enrolledCourses = courseDocs.map((course) => {
                const cId = String(course._id);
                const cSlug = String(course.slug || course.id || cId);
                const cLegacyId = course.id ? String(course.id) : '';
                // Build unified Video (40 pts) + MCQ (10 pts) points map so Classroom matches Batch Dashboard & LMS 1:1
                const itemPointsMap = new Map();
                const lectureAliasToCanonical = new Map();
                const canonicalLecturesFlat = [];
                let totalPossiblePoints = 0;
                let totalLectures = 0;
                const collectItems = (lecs) => {
                    (lecs || []).forEach((l) => {
                        const lid = String(l.id || l._id || '');
                        const lOid = l._id ? String(l._id) : '';
                        const lPts = Math.max(1, Number(l.points) || 40);
                        if (lid && !itemPointsMap.has(lid)) {
                            itemPointsMap.set(lid, lPts);
                            canonicalLecturesFlat.push({ id: lid, titleNorm: String(l.title || '').trim().toLowerCase() });
                            if (lOid && lOid !== lid)
                                lectureAliasToCanonical.set(lOid, lid);
                            totalPossiblePoints += lPts;
                            totalLectures += 1;
                        }
                        if (Array.isArray(l.mcqs)) {
                            l.mcqs.forEach((m, mIdx) => {
                                const mid = String(m.id || `${lid}-mcq-${mIdx}`);
                                const mPts = Math.max(1, Number(m.points) || 10);
                                if (mid && !itemPointsMap.has(mid)) {
                                    itemPointsMap.set(mid, mPts);
                                    totalPossiblePoints += mPts;
                                }
                            });
                        }
                    });
                };
                if (Array.isArray(course.curriculumSections) && course.curriculumSections.length > 0) {
                    course.curriculumSections.forEach((sec) => collectItems(sec.lectures));
                }
                else if (Array.isArray(course.curriculumSubjects) && course.curriculumSubjects.length > 0) {
                    course.curriculumSubjects.forEach((subj) => {
                        (subj.units || []).forEach((u) => {
                            (u.chapters || []).forEach((ch) => collectItems(ch.lectures));
                        });
                    });
                }
                const trackFreeLecs = [
                    ...(courseFreeAliasesByTrack.get(cId) || []),
                    ...(cSlug !== cId ? courseFreeAliasesByTrack.get(cSlug) || [] : []),
                    ...(cLegacyId && cLegacyId !== cId && cLegacyId !== cSlug ? courseFreeAliasesByTrack.get(cLegacyId) || [] : [])
                ];
                for (const fl of trackFreeLecs) {
                    const flId = fl.id ? String(fl.id) : '';
                    const flOid = fl._id ? String(fl._id) : '';
                    const flTitleNorm = String(fl.title || '').trim().toLowerCase();
                    const match = canonicalLecturesFlat.find((cl) => cl.id === flId || cl.id === flOid) ||
                        (flTitleNorm ? canonicalLecturesFlat.find((cl) => cl.titleNorm === flTitleNorm) : undefined) ||
                        (canonicalLecturesFlat.length === 1 && trackFreeLecs.length === 1
                            ? canonicalLecturesFlat[0]
                            : undefined);
                    if (match) {
                        if (flId && flId !== match.id)
                            lectureAliasToCanonical.set(flId, match.id);
                        if (flOid && flOid !== match.id)
                            lectureAliasToCanonical.set(flOid, match.id);
                    }
                }
                // Gather all matching WatchProgress records for this course
                const matchedProgress = [
                    ...(progressByCourse.get(cId) || []),
                    ...(cSlug !== cId ? progressByCourse.get(cSlug) || [] : []),
                    ...(cLegacyId && cLegacyId !== cId && cLegacyId !== cSlug ? progressByCourse.get(cLegacyId) || [] : [])
                ];
                const bestByItem = new Map();
                let lastLectureId = '';
                let lastWatchedAt = null;
                for (const wp of matchedProgress) {
                    const rawItemKey = String(wp.lectureId || '');
                    const itemKey = lectureAliasToCanonical.get(rawItemKey) || rawItemKey;
                    if (!itemKey || !itemPointsMap.has(itemKey))
                        continue;
                    const rawPct = Number(wp.percentageWatched);
                    const derivedPct = (!Number.isFinite(rawPct) || rawPct <= 0) &&
                        Number(wp.totalDurationSeconds) > 0 &&
                        Number(wp.lastPositionSeconds) > 0
                        ? Math.round((Number(wp.lastPositionSeconds) / Number(wp.totalDurationSeconds)) * 100)
                        : rawPct;
                    const pct = Math.max(0, Math.min(100, Number.isFinite(derivedPct) ? derivedPct : 0));
                    const done = Boolean(wp.isCompleted || pct >= 90);
                    const prev = bestByItem.get(itemKey);
                    if (!prev || pct > prev.pct || (done && !prev.done)) {
                        bestByItem.set(itemKey, { pct: done ? 100 : pct, done });
                    }
                    const wpDate = wp.lastWatchedAt ? new Date(wp.lastWatchedAt) : null;
                    if (wpDate && (!lastWatchedAt || wpDate > lastWatchedAt)) {
                        lastWatchedAt = wpDate;
                        lastLectureId = itemKey;
                    }
                }
                let completedLectures = 0;
                let earnedPoints = 0;
                bestByItem.forEach((val, itemKey) => {
                    const pts = itemPointsMap.get(itemKey) || 0;
                    if (val.done) {
                        earnedPoints += pts;
                        if (pts >= 20)
                            completedLectures += 1;
                    }
                    else {
                        earnedPoints += Math.round((pts * val.pct) / 100);
                    }
                });
                const effectiveTotal = totalLectures;
                const progressPercent = totalPossiblePoints > 0 ? Math.min(100, Number(((earnedPoints / totalPossiblePoints) * 100).toFixed(2))) : 0;
                const purchasedAt = purchasedAtMap.get(cId) ||
                    purchasedAtMap.get(cSlug) ||
                    (cLegacyId ? purchasedAtMap.get(cLegacyId) : undefined) ||
                    (userDoc?.createdAt ? new Date(userDoc.createdAt) : new Date());
                return {
                    id: cId,
                    slug: cSlug,
                    title: course.title || 'DK Academy Course',
                    coverImage: course.coverImage || '/img/dk-results-banner.jpeg',
                    category: course.category || 'JEE Main & Advanced',
                    instructor: course.leadFaculty?.name || course.instructor || 'DK Sir',
                    purchasedAt: purchasedAt.toISOString(),
                    totalLectures: effectiveTotal,
                    completedLectures,
                    progressPercent,
                    lastLectureId,
                    lastWatchedAt: lastWatchedAt ? lastWatchedAt.toISOString() : null,
                    learnUrl: lastLectureId
                        ? `/lms/course/${cSlug}?lecture=${encodeURIComponent(lastLectureId)}`
                        : `/lms/course/${cSlug}`
                };
            });
            // Also include any FreeLecture tracks the student enrolled in OR actively watched
            const resolvedCourseAliases = new Set();
            for (const c of courseDocs) {
                resolvedCourseAliases.add(String(c._id));
                if (c.slug)
                    resolvedCourseAliases.add(String(c.slug));
                if (c.id)
                    resolvedCourseAliases.add(String(c.id));
            }
            const freeCandidateIds = new Set();
            candidateIds.forEach((cid) => {
                if (!resolvedCourseAliases.has(cid))
                    freeCandidateIds.add(cid);
            });
            for (const wp of watchRecords) {
                const wcid = String(wp.courseId || '').trim();
                if (wcid && !resolvedCourseAliases.has(wcid))
                    freeCandidateIds.add(wcid);
            }
            if (freeCandidateIds.size > 0) {
                const freeLecturesMatched = await FreeLecture.find({
                    trackId: { $in: Array.from(freeCandidateIds) },
                    status: 'Published'
                })
                    .sort({ order: 1, createdAt: 1 })
                    .lean()
                    .catch(() => []);
                const groupedFree = new Map();
                for (const fl of freeLecturesMatched) {
                    const tid = String(fl.trackId || '').trim();
                    if (!tid)
                        continue;
                    if (!groupedFree.has(tid))
                        groupedFree.set(tid, []);
                    groupedFree.get(tid).push(fl);
                }
                groupedFree.forEach((lecs, tid) => {
                    const first = lecs[0];
                    const itemPointsMap = new Map();
                    let totalPossiblePoints = 0;
                    lecs.forEach((fl, idx) => {
                        const lid = String(fl.id || fl._id || `fl-${idx + 1}`);
                        const lPts = Math.max(1, Number(fl.points) || 40);
                        if (lid && !itemPointsMap.has(lid)) {
                            itemPointsMap.set(lid, lPts);
                            totalPossiblePoints += lPts;
                        }
                        if (Array.isArray(fl.mcqs)) {
                            fl.mcqs.forEach((m, mIdx) => {
                                const mid = String(m.id || `${lid}-mcq-${mIdx}`);
                                const mPts = Math.max(1, Number(m.points) || 10);
                                if (mid && !itemPointsMap.has(mid)) {
                                    itemPointsMap.set(mid, mPts);
                                    totalPossiblePoints += mPts;
                                }
                            });
                        }
                    });
                    const matchedProgress = progressByCourse.get(tid) || [];
                    const bestByItem = new Map();
                    let lastLectureId = '';
                    let lastWatchedAt = null;
                    for (const wp of matchedProgress) {
                        const itemKey = String(wp.lectureId || '');
                        if (!itemKey || !itemPointsMap.has(itemKey))
                            continue;
                        const pct = Math.max(0, Math.min(100, Number(wp.percentageWatched) || 0));
                        const done = Boolean(wp.isCompleted || pct >= 90);
                        const prev = bestByItem.get(itemKey);
                        if (!prev || pct > prev.pct || (done && !prev.done)) {
                            bestByItem.set(itemKey, { pct: done ? 100 : pct, done });
                        }
                        const wpDate = wp.lastWatchedAt ? new Date(wp.lastWatchedAt) : null;
                        if (wpDate && (!lastWatchedAt || wpDate > lastWatchedAt)) {
                            lastWatchedAt = wpDate;
                            lastLectureId = itemKey;
                        }
                    }
                    let completedLectures = 0;
                    let earnedPoints = 0;
                    bestByItem.forEach((val, itemKey) => {
                        const pts = itemPointsMap.get(itemKey) || 0;
                        if (val.done) {
                            earnedPoints += pts;
                            if (pts >= 20)
                                completedLectures += 1;
                        }
                        else {
                            earnedPoints += Math.round((pts * val.pct) / 100);
                        }
                    });
                    const effectiveTotal = lecs.length;
                    const progressPercent = totalPossiblePoints > 0 ? Math.min(100, Number(((earnedPoints / totalPossiblePoints) * 100).toFixed(2))) : 0;
                    enrolledCourses.push({
                        id: tid,
                        slug: tid,
                        title: first.trackTitle || first.title || 'Free Lecture Series',
                        coverImage: first.thumbnailUrl || '/img/dk-sir-real.jpg',
                        category: first.subject ? `${first.subject} · Free Series` : 'Free Lectures',
                        instructor: first.facultyName || 'Dharmendra Kumar (DK Sir)',
                        purchasedAt: (lastWatchedAt || first.createdAt || userDoc?.createdAt || new Date()).toISOString(),
                        totalLectures: effectiveTotal,
                        completedLectures,
                        progressPercent,
                        lastLectureId,
                        lastWatchedAt: lastWatchedAt ? lastWatchedAt.toISOString() : null,
                        learnUrl: lastLectureId
                            ? `/lms/course/${encodeURIComponent(tid)}?lesson=${encodeURIComponent(lastLectureId)}&from=classroom`
                            : `/lms/course/${encodeURIComponent(tid)}?from=classroom`
                    });
                });
            }
            // 2. Build real Notifications (live sessions + course announcements + answered doubts + order confirmations)
            const courseSlugsAndIds = enrolledCourses.flatMap((c) => [c.id, c.slug]);
            const [liveSessions, batchAnnouncements] = await Promise.all([
                courseSlugsAndIds.length > 0
                    ? LiveSession.find({
                        status: 'LIVE',
                        $or: [
                            { courseId: { $in: courseSlugsAndIds } },
                            { courseSlug: { $in: courseSlugsAndIds } },
                            { batchId: { $in: courseSlugsAndIds } }
                        ]
                    })
                        .sort({ startedAt: -1 })
                        .limit(5)
                        .lean()
                        .catch(() => [])
                    : Promise.resolve([]),
                BatchAnnouncement.find({
                    courseId: { $in: ['all', ...courseSlugsAndIds] }
                })
                    .sort({ createdAt: -1 })
                    .limit(10)
                    .lean()
                    .catch(() => [])
            ]);
            const notifications = [];
            for (const ba of batchAnnouncements) {
                notifications.push({
                    id: `ann-${ba._id}`,
                    type: 'announcement',
                    title: ba.title || 'Course Announcement',
                    message: ba.message || '',
                    timestamp: new Date(ba.createdAt || Date.now()).toISOString(),
                    link: ba.courseId && ba.courseId !== 'all' ? `/classroom/batch/${encodeURIComponent(ba.courseId)}` : '/classroom'
                });
            }
            for (const ls of liveSessions) {
                notifications.push({
                    id: `live-${ls._id}`,
                    type: 'live',
                    title: 'Live Class In Progress',
                    message: `${ls.title} by ${ls.teacherName || 'DK Sir'}`,
                    timestamp: (ls.startedAt || ls.createdAt || new Date()).toISOString(),
                    link: ls.courseSlug ? `/lms/course/${ls.courseSlug}` : '/dashboard'
                });
            }
            for (const d of studentDoubts) {
                if (d.status === 'ANSWERED' && d.answer?.answerText) {
                    notifications.push({
                        id: `doubt-${d._id}`,
                        type: 'doubt',
                        title: 'Your doubt was answered:',
                        message: `${d.answer.adminName || 'Faculty'} replied to "${String(d.doubtTitle || d.question || '').slice(0, 60)}"`,
                        timestamp: new Date(d.answer.answeredAt || d.updatedAt || Date.now()).toISOString(),
                        link: '/dashboard?tab=support'
                    });
                }
            }
            for (const ord of orders.slice(0, 5)) {
                notifications.push({
                    id: `order-${ord._id}`,
                    type: 'enrollment',
                    title: 'Enrollment Confirmed',
                    message: `You now have access to ${ord.courseTitle || 'your batch'}.`,
                    timestamp: new Date(ord.createdAt || Date.now()).toISOString(),
                    link: ord.courseId ? `/lms/course/${ord.courseId}` : '/classroom'
                });
            }
            notifications.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            // 3. Build real, deduplicated IST Daily Activity Heatmap (12 cols x 7 rows = 84 days window)
            const seenEventDay = new Set();
            const activityByDay = new Map();
            const addUniqueActivity = (eventId, key) => {
                if (!key)
                    return;
                const dedupeKey = `${eventId}::${key}`;
                if (seenEventDay.has(dedupeKey))
                    return;
                seenEventDay.add(dedupeKey);
                activityByDay.set(key, (activityByDay.get(key) || 0) + 1);
            };
            for (const wp of watchRecords) {
                const lid = String(wp.lectureId || wp._id || '');
                const recordedDates = Array.isArray(wp.activityDates) ? wp.activityDates : [];
                if (recordedDates.length > 0) {
                    for (const dk of recordedDates)
                        addUniqueActivity(`w:${lid}`, String(dk));
                }
                else {
                    addUniqueActivity(`w:${lid}`, toISTDateKey(wp.lastWatchedAt || wp.completedAt));
                }
            }
            for (const ts of testSubmissions) {
                addUniqueActivity(`t:${String(ts._id || '')}`, toISTDateKey(ts.createdAt || ts.submittedAt));
            }
            for (const d of studentDoubts) {
                addUniqueActivity(`d:${String(d._id || '')}`, toISTDateKey(d.createdAt));
            }
            let totalActivities = 0;
            activityByDay.forEach((count) => {
                totalActivities += count;
            });
            // Calculate real consecutive study streak ending today (or yesterday) in IST
            const todayKey = toISTDateKey(new Date()) || new Date().toISOString().slice(0, 10);
            const shiftDayKey = (baseKey, deltaDays) => {
                const dt = new Date(`${baseKey}T00:00:00Z`);
                dt.setUTCDate(dt.getUTCDate() + deltaDays);
                return dt.toISOString().slice(0, 10);
            };
            let currentStreak = 0;
            let cursorKey = activityByDay.has(todayKey) ? todayKey : shiftDayKey(todayKey, -1);
            while (activityByDay.has(cursorKey) && (activityByDay.get(cursorKey) || 0) > 0) {
                currentStreak += 1;
                cursorKey = shiftDayKey(cursorKey, -1);
            }
            const WINDOW_DAYS = 84; // 12 weeks x 7 days
            const endKey = shiftDayKey(todayKey, -(weekOffset * 28));
            const days = [];
            for (let i = WINDOW_DAYS - 1; i >= 0; i--) {
                const key = shiftDayKey(endKey, -i);
                const count = activityByDay.get(key) || 0;
                const level = count === 0 ? 0 : count === 1 ? 1 : count <= 3 ? 2 : count <= 6 ? 3 : 4;
                days.push({ date: key, count, level });
            }
            const dateRangeLabel = days.length > 0 ? formatISTRangeLabel(days[0].date, days[days.length - 1].date) : '';
            const rawSettings = settingsDoc?.data || {};
            res.status(200).json({
                success: true,
                data: {
                    enrolledCourses,
                    hasEnrollments: enrolledCourses.length > 0,
                    settings: {
                        overviewVideoUrl: String(rawSettings.overviewVideoUrl || '').trim(),
                        enableLeaderboard: rawSettings.enableLeaderboard !== false,
                        enableHeatmap: rawSettings.enableHeatmap !== false
                    },
                    notifications: notifications.slice(0, 15),
                    heatmap: {
                        totalActivities,
                        activeDays: activityByDay.size,
                        currentStreak,
                        dateRangeLabel,
                        weekOffset,
                        days
                    }
                }
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Classroom Overview Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to load classroom overview' });
        }
    },
    // 11. Batch Overview Dashboard (Modules, Sub-Modules, Score, Announcements & Real Leaderboard)
    getBatchDashboard: async (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
            if (!req.user?._id) {
                res.status(401).json({ success: false, message: 'Authentication required' });
                return;
            }
            const courseIdParam = String(req.params.courseId || '').trim();
            if (!courseIdParam) {
                res.status(400).json({ success: false, message: 'Course ID is required' });
                return;
            }
            const isOid = mongoose.Types.ObjectId.isValid(courseIdParam);
            let course = await Course.findOne(isOid
                ? { $or: [{ _id: courseIdParam }, { slug: courseIdParam }, { id: courseIdParam }] }
                : { $or: [{ slug: courseIdParam }, { id: courseIdParam }] }).lean();
            // Fallback: resolve Free Lecture track (e.g. /classroom/batch/free-math-coordinate-geometry)
            if (!course) {
                const freeLecOr = [
                    { trackId: courseIdParam },
                    { id: courseIdParam }
                ];
                if (isOid)
                    freeLecOr.push({ _id: courseIdParam });
                const freeLectures = await FreeLecture.find({
                    $or: freeLecOr,
                    status: 'Published'
                })
                    .sort({ order: 1, createdAt: 1 })
                    .lean()
                    .catch(() => []);
                if (freeLectures.length > 0) {
                    const first = freeLectures[0];
                    const resolvedTrackId = String(first.trackId || courseIdParam);
                    course = {
                        _id: resolvedTrackId,
                        id: resolvedTrackId,
                        slug: resolvedTrackId,
                        title: first.trackTitle || first.title || 'Free Lecture Series',
                        category: first.subject ? `${first.subject} · Free Series` : 'Free Lectures',
                        instructor: first.facultyName || 'Dharmendra Kumar (DK Sir)',
                        price: 0,
                        isFree: true,
                        coverImage: first.thumbnailUrl || '/img/dk-sir-real.jpg',
                        curriculumSections: [
                            {
                                id: `track-${resolvedTrackId}`,
                                title: first.trackTitle || 'All Video Lectures',
                                description: first.description || 'Complete free lecture series with practice sheets.',
                                lectures: freeLectures.map((fl, idx) => ({
                                    id: String(fl.id || fl._id || `fl-${idx + 1}`),
                                    _id: fl._id ? String(fl._id) : undefined,
                                    title: String(fl.title || `Lecture ${idx + 1}`),
                                    duration: String(fl.duration || '45 min'),
                                    points: Math.max(1, Number(fl.points) || 40),
                                    mcqs: Array.isArray(fl.mcqs) ? fl.mcqs : []
                                }))
                            }
                        ]
                    };
                }
            }
            if (!course) {
                res.status(404).json({ success: false, message: 'Course not found' });
                return;
            }
            const userId = req.user._id;
            const roleUpper = String(req.user.role || '').toUpperCase();
            const isStaff = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'FACULTY', 'DIRECTOR'].includes(roleUpper);
            const cId = String(course._id);
            const cSlug = String(course.slug || course.id || cId);
            const candidateCourseIds = Array.from(new Set([courseIdParam, cId, cSlug, ...(course.id ? [String(course.id)] : [])].filter(Boolean)));
            // Verify enrollment via User.enrolledCourses OR successful Order (unless free or staff)
            const isFreeCourse = Number(course.price) === 0 || course.isFree === true;
            const userEmail = String(req.user.email || '').trim().toLowerCase();
            if (!isStaff && !isFreeCourse) {
                const enrolled = Array.isArray(req.user.enrolledCourses) ? req.user.enrolledCourses : [];
                let hasAccess = enrolled.some((c) => {
                    const idVal = typeof c === 'string' ? c : c?.courseId || c?.id || c?._id || String(c);
                    return idVal === 'all-access' || candidateCourseIds.includes(String(idVal));
                });
                if (!hasAccess) {
                    const paidOrder = await Order.findOne({
                        status: 'SUCCESS',
                        courseId: { $in: candidateCourseIds },
                        $or: [
                            { userId },
                            ...(userEmail ? [{ studentEmail: userEmail }] : [])
                        ]
                    })
                        .select('_id')
                        .lean()
                        .catch(() => null);
                    hasAccess = Boolean(paidOrder);
                }
                if (!hasAccess) {
                    res.status(403).json({ success: false, message: 'Please enroll in this batch to open its dashboard.' });
                    return;
                }
            }
            // Fetch ALL enrolled students (User.enrolledCourses + SUCCESS Orders), WatchProgress, FreeLecture aliases, LiveSessions, and Settings
            const [allProgress, liveSessions, enrolledUsersDirect, paidOrders, settingsDoc, trackFreeLectures] = await Promise.all([
                WatchProgress.find({ courseId: { $in: candidateCourseIds } })
                    .select('studentId lectureId lastPositionSeconds totalDurationSeconds percentageWatched isCompleted lastWatchedAt')
                    .lean()
                    .catch(() => []),
                LiveSession.find({
                    $or: [
                        { courseId: { $in: candidateCourseIds } },
                        { courseSlug: { $in: candidateCourseIds } },
                        { batchId: { $in: candidateCourseIds } }
                    ]
                })
                    .sort({ startedAt: -1, createdAt: -1 })
                    .limit(10)
                    .lean()
                    .catch(() => []),
                User.find({
                    role: 'STUDENT',
                    $or: [
                        { enrolledCourses: { $in: candidateCourseIds } },
                        { 'enrolledCourses.courseId': { $in: candidateCourseIds } },
                        { 'enrolledCourses.id': { $in: candidateCourseIds } },
                        { enrolledCourses: 'all-access' }
                    ]
                })
                    .select('name avatarUrl studentId')
                    .lean()
                    .catch(() => []),
                Order.find({
                    status: 'SUCCESS',
                    courseId: { $in: candidateCourseIds }
                })
                    .select('userId studentName studentEmail createdAt')
                    .lean()
                    .catch(() => []),
                CMSConfig.findOne({ key: 'classroom_settings' }).lean().catch(() => null),
                FreeLecture.find({ trackId: { $in: candidateCourseIds } })
                    .select('_id id title trackId order')
                    .lean()
                    .catch(() => [])
            ]);
            // Normalize modules (from curriculumSections or curriculumSubjects) including MCQs
            const rawModules = [];
            const mapMcqList = (l, lecId) => {
                if (!Array.isArray(l?.mcqs))
                    return [];
                return l.mcqs.map((m, mIdx) => ({
                    id: String(m.id || `${lecId}-mcq-${mIdx}`),
                    points: Math.max(1, Number(m.points) || 10)
                }));
            };
            if (Array.isArray(course.curriculumSections) && course.curriculumSections.length > 0) {
                course.curriculumSections.forEach((sec, idx) => {
                    rawModules.push({
                        id: String(sec.id || `mod-${idx + 1}`),
                        title: String(sec.title || `Module ${idx + 1}`),
                        description: String(sec.description || ''),
                        lectures: (Array.isArray(sec.lectures) ? sec.lectures : []).map((l, lIdx) => {
                            const lid = String(l.id || l._id || `lec-${idx + 1}-${lIdx + 1}`);
                            const aliasId = l._id && String(l._id) !== lid ? String(l._id) : undefined;
                            return {
                                id: lid,
                                aliasId,
                                title: String(l.title || `Lecture ${lIdx + 1}`),
                                duration: String(l.duration || '45 min'),
                                points: Math.max(1, Number(l.points) || 40),
                                mcqs: mapMcqList(l, lid)
                            };
                        })
                    });
                });
            }
            else if (Array.isArray(course.curriculumSubjects) && course.curriculumSubjects.length > 0) {
                course.curriculumSubjects.forEach((subj, sIdx) => {
                    (subj.units || []).forEach((u, uIdx) => {
                        (u.chapters || []).forEach((ch, cIdx) => {
                            rawModules.push({
                                id: String(ch.id || `mod-${sIdx}-${uIdx}-${cIdx}`),
                                title: String(ch.title || u.title || `${subj.name || 'Module'} ${cIdx + 1}`),
                                description: String(ch.description || u.description || ''),
                                lectures: (Array.isArray(ch.lectures) ? ch.lectures : []).map((l, lIdx) => {
                                    const lid = String(l.id || l._id || `lec-${sIdx}-${uIdx}-${cIdx}-${lIdx}`);
                                    const aliasId = l._id && String(l._id) !== lid ? String(l._id) : undefined;
                                    return {
                                        id: lid,
                                        aliasId,
                                        title: String(l.title || `Lecture ${lIdx + 1}`),
                                        duration: String(l.duration || '45 min'),
                                        points: Math.max(1, Number(l.points) || 40),
                                        mcqs: mapMcqList(l, lid)
                                    };
                                })
                            });
                        });
                    });
                });
            }
            // Build unified lecture + MCQ points lookup & ID alias map (matches id, _id, AND synced FreeLecture id/_id cleanly)
            const lecturePointsMap = new Map();
            const lectureAliasToCanonical = new Map();
            const canonicalLecturesFlat = [];
            rawModules.forEach((m) => {
                m.lectures.forEach((l) => {
                    lecturePointsMap.set(l.id, l.points);
                    canonicalLecturesFlat.push({ id: l.id, titleNorm: String(l.title || '').trim().toLowerCase() });
                    if (l.aliasId) {
                        lectureAliasToCanonical.set(l.aliasId, l.id);
                    }
                    l.mcqs.forEach((mcq) => lecturePointsMap.set(mcq.id, mcq.points));
                });
            });
            // Map synced FreeLecture docs (e.g. `lec-1798453576382-6053`) to Course canonical lecture IDs (e.g. `lec-1`)
            // so WatchProgress written from CourseLmsPage always credits both Score and Leaderboard.
            for (const fl of trackFreeLectures) {
                const flId = fl.id ? String(fl.id) : '';
                const flOid = fl._id ? String(fl._id) : '';
                const flTitleNorm = String(fl.title || '').trim().toLowerCase();
                const match = canonicalLecturesFlat.find((cl) => cl.id === flId || cl.id === flOid) ||
                    (flTitleNorm ? canonicalLecturesFlat.find((cl) => cl.titleNorm === flTitleNorm) : undefined) ||
                    (canonicalLecturesFlat.length === 1 && trackFreeLectures.length === 1
                        ? canonicalLecturesFlat[0]
                        : undefined);
                if (match) {
                    if (flId && flId !== match.id)
                        lectureAliasToCanonical.set(flId, match.id);
                    if (flOid && flOid !== match.id)
                        lectureAliasToCanonical.set(flOid, match.id);
                }
            }
            // Build current student's per-lecture progress map + weighted score per student
            const myProgressMap = new Map();
            const bestByStudentLecture = new Map();
            for (const wp of allProgress) {
                const sid = String(wp.studentId || '');
                const rawLecId = String(wp.lectureId || '');
                const lecId = lectureAliasToCanonical.get(rawLecId) || rawLecId;
                if (!sid || !lecId)
                    continue;
                const rawPct = Number(wp.percentageWatched);
                const derivedPct = (!Number.isFinite(rawPct) || rawPct <= 0) &&
                    Number(wp.totalDurationSeconds) > 0 &&
                    Number(wp.lastPositionSeconds) > 0
                    ? Math.round((Number(wp.lastPositionSeconds) / Number(wp.totalDurationSeconds)) * 100)
                    : rawPct;
                const pct = Math.max(0, Math.min(100, Number.isFinite(derivedPct) ? derivedPct : 0));
                const done = Boolean(wp.isCompleted || pct >= 90);
                if (sid === String(userId)) {
                    const prev = myProgressMap.get(lecId);
                    if (!prev || pct > prev.pct || done) {
                        myProgressMap.set(lecId, { pct: done ? 100 : pct, isCompleted: done });
                    }
                }
                if (!bestByStudentLecture.has(sid))
                    bestByStudentLecture.set(sid, new Map());
                const lecMap = bestByStudentLecture.get(sid);
                const prev = lecMap.get(lecId);
                if (!prev || pct > prev.pct || (done && !prev.isCompleted)) {
                    lecMap.set(lecId, { pct: done ? 100 : pct, isCompleted: done });
                }
            }
            // Compute weighted score per student strictly over existing course lectures & MCQs (no ghost points!)
            const scoreByStudent = new Map();
            bestByStudentLecture.forEach((lecMap, sid) => {
                let total = 0;
                lecMap.forEach((val, itemId) => {
                    const maxPts = lecturePointsMap.get(itemId);
                    if (maxPts === undefined)
                        return; // Ignore deleted/stale IDs!
                    total += val.isCompleted ? maxPts : Math.round((maxPts * val.pct) / 100);
                });
                scoreByStudent.set(sid, total);
            });
            // Build unified profile map of all enrolled students (User + Order + Progress)
            const userMap = new Map();
            for (const u of enrolledUsersDirect) {
                const sid = String(u._id);
                userMap.set(sid, {
                    name: u.name || 'Student',
                    avatar: u.avatarUrl || '',
                    studentId: u.studentId || ''
                });
                if (!scoreByStudent.has(sid))
                    scoreByStudent.set(sid, 0);
            }
            const extraUserIds = new Set();
            for (const ord of paidOrders) {
                if (ord.userId) {
                    const oid = String(ord.userId);
                    if (!scoreByStudent.has(oid))
                        scoreByStudent.set(oid, 0);
                    if (!userMap.has(oid) && mongoose.Types.ObjectId.isValid(oid))
                        extraUserIds.add(oid);
                    else if (!userMap.has(oid) && ord.studentName) {
                        userMap.set(oid, { name: ord.studentName, avatar: '' });
                    }
                }
            }
            scoreByStudent.forEach((_pts, sid) => {
                if (!userMap.has(sid) && mongoose.Types.ObjectId.isValid(sid))
                    extraUserIds.add(sid);
            });
            if (extraUserIds.size > 0) {
                const extraDocs = await User.find({ _id: { $in: Array.from(extraUserIds) } })
                    .select('name avatarUrl studentId')
                    .lean()
                    .catch(() => []);
                for (const u of extraDocs) {
                    userMap.set(String(u._id), {
                        name: u.name || 'Student',
                        avatar: u.avatarUrl || '',
                        studentId: u.studentId || ''
                    });
                }
            }
            let totalLectures = 0;
            let completedLectures = 0;
            let completedModules = 0;
            let totalMcqs = 0;
            let solvedMcqs = 0;
            let totalPossiblePoints = 0;
            let myScore = 0;
            const modules = rawModules.map((mod) => {
                const lecs = mod.lectures.map((lec) => {
                    totalLectures += 1;
                    totalPossiblePoints += lec.points;
                    const prog = myProgressMap.get(lec.id);
                    const isCompleted = Boolean(prog?.isCompleted);
                    const pct = prog?.pct || 0;
                    let earnedLecturePts = 0;
                    if (isCompleted) {
                        completedLectures += 1;
                        earnedLecturePts = lec.points;
                        myScore += lec.points;
                    }
                    else if (pct > 0) {
                        earnedLecturePts = Math.round((lec.points * pct) / 100);
                        myScore += earnedLecturePts;
                    }
                    let lecMcqTotal = 0;
                    let lecMcqSolved = 0;
                    let lecMcqEarnedPts = 0;
                    let lecMcqMaxPts = 0;
                    for (const mcq of lec.mcqs) {
                        totalMcqs += 1;
                        lecMcqTotal += 1;
                        totalPossiblePoints += mcq.points;
                        lecMcqMaxPts += mcq.points;
                        const mp = myProgressMap.get(mcq.id);
                        if (mp?.isCompleted) {
                            solvedMcqs += 1;
                            lecMcqSolved += 1;
                            lecMcqEarnedPts += mcq.points;
                            myScore += mcq.points;
                        }
                    }
                    return {
                        id: lec.id,
                        title: lec.title,
                        duration: lec.duration,
                        points: lec.points,
                        earnedPoints: earnedLecturePts + lecMcqEarnedPts,
                        maxPoints: lec.points + lecMcqMaxPts,
                        mcqCount: lecMcqTotal,
                        mcqSolvedCount: lecMcqSolved,
                        isCompleted,
                        percentageWatched: pct
                    };
                });
                const modCompletedCount = lecs.filter((l) => l.isCompleted).length;
                const isModuleCompleted = lecs.length > 0 && modCompletedCount === lecs.length;
                if (isModuleCompleted)
                    completedModules += 1;
                return {
                    id: mod.id,
                    title: mod.title,
                    description: mod.description,
                    completedCount: modCompletedCount,
                    totalCount: lecs.length,
                    isCompleted: isModuleCompleted,
                    lectures: lecs
                };
            });
            const progressPercent = totalPossiblePoints > 0 ? Math.min(100, Number(((myScore / totalPossiblePoints) * 100).toFixed(2))) : 0;
            // Ensure current student appears in leaderboard calculation
            const myKey = String(userId);
            scoreByStudent.set(myKey, Math.max(scoreByStudent.get(myKey) || 0, myScore));
            if (!userMap.has(myKey)) {
                userMap.set(myKey, {
                    name: req.user.name || 'You',
                    avatar: req.user.avatarUrl || '',
                    studentId: req.user.studentId || ''
                });
            }
            const rankedEntries = Array.from(scoreByStudent.entries()).sort((a, b) => {
                if (b[1] !== a[1])
                    return b[1] - a[1];
                return (userMap.get(a[0])?.name || '').localeCompare(userMap.get(b[0])?.name || '');
            });
            const leaderboard = rankedEntries.slice(0, 10).map(([sid, pts], idx) => ({
                userId: sid,
                name: userMap.get(sid)?.name || 'Aspirant',
                avatar: userMap.get(sid)?.avatar || '',
                studentId: userMap.get(sid)?.studentId || '',
                rank: idx + 1,
                points: pts,
                isCurrentUser: sid === myKey
            }));
            const myRankIdx = rankedEntries.findIndex(([sid]) => sid === myKey);
            const totalRanked = rankedEntries.length;
            const aheadPercent = totalRanked <= 1 ? 100 : Math.max(0, Math.round(((totalRanked - (myRankIdx + 1)) / (totalRanked - 1)) * 10000) / 100);
            const [batchAnnouncements, freeCertDoc] = await Promise.all([
                BatchAnnouncement.find({
                    courseId: { $in: ['all', ...candidateCourseIds] }
                })
                    .sort({ createdAt: -1 })
                    .limit(30)
                    .lean()
                    .catch(() => []),
                !course.certificateConfig
                    ? CMSConfig.findOne({ key: `free_cert_config_${cSlug}` }).lean().catch(() => null)
                    : Promise.resolve(null)
            ]);
            const announcements = [
                ...batchAnnouncements.map((ba) => ({
                    id: String(ba._id),
                    title: ba.title || 'Course Announcement',
                    message: ba.message || '',
                    status: (ba.priority || 'normal').toUpperCase(),
                    timestamp: new Date(ba.createdAt || Date.now()).toISOString()
                })),
                ...liveSessions.map((ls) => ({
                    id: `live-${String(ls._id)}`,
                    title: ls.title || 'Live Class Update',
                    message: `${ls.status === 'LIVE' ? 'LIVE NOW' : ls.status} — ${ls.teacherName || 'DK Sir'}`,
                    status: ls.status,
                    timestamp: new Date(ls.startedAt || ls.createdAt || Date.now()).toISOString()
                }))
            ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            const rawCert = course.certificateConfig || freeCertDoc?.data || {};
            const minPctForCert = Math.max(1, Math.min(100, Number(rawCert.minProgressPercent) || 100));
            const isCertUnlocked = rawCert.enabled !== false && progressPercent >= minPctForCert;
            let certificateId = '';
            let issuedAtIso = '';
            if (isCertUnlocked) {
                const issued = await maybeIssueCertificateForStudent({
                    userId,
                    studentName: req.user.name || 'Student',
                    courseIdOrSlug: cId
                });
                if (issued) {
                    certificateId = issued.certificateId;
                    issuedAtIso = issued.issuedAt;
                }
            }
            const certificateConfig = {
                enabled: rawCert.enabled !== false,
                title: String(rawCert.title || 'Certificate of Completion'),
                subtitle: String(rawCert.subtitle || 'This is proudly presented to'),
                bodyText: String(rawCert.bodyText || 'for successfully completing all required modules of'),
                issuerName: String(rawCert.issuerName || course.leadFaculty?.name || course.instructor || 'Dharmendra Kumar (DK Sir)'),
                issuerDesignation: String(rawCert.issuerDesignation || 'Founder & Director'),
                signatureUrl: String(rawCert.signatureUrl || ''),
                templateImageUrl: String(rawCert.templateImageUrl || ''),
                minProgressPercent: minPctForCert,
                brandTagline: String(rawCert.brandTagline || 'DK ACADEMY JEE'),
                accentColor: String(rawCert.accentColor || '#2563eb'),
                textColor: String(rawCert.textColor || '#0f172a'),
                orientation: rawCert.orientation === 'portrait' ? 'portrait' : 'landscape',
                showLogo: rawCert.showLogo !== false,
                showDate: rawCert.showDate !== false,
                showCertificateId: rawCert.showCertificateId !== false,
                studentNameTopPercent: Math.max(10, Math.min(90, Number(rawCert.studentNameTopPercent) || 48)),
                studentNameFontSize: Math.max(18, Math.min(96, Number(rawCert.studentNameFontSize) || 44)),
                certificateId,
                issuedAt: issuedAtIso,
                verifyUrl: certificateId ? `/verify/${certificateId}` : ''
            };
            const rawSettings = settingsDoc?.data || {};
            res.status(200).json({
                success: true,
                data: {
                    course: {
                        id: cId,
                        slug: cSlug,
                        title: course.title || 'DK Academy Batch',
                        category: course.category || 'JEE Main & Advanced',
                        instructor: course.leadFaculty?.name || course.instructor || 'DK Sir'
                    },
                    summary: {
                        progressPercent,
                        completedModules,
                        totalModules: modules.length,
                        completedSubModules: completedLectures,
                        totalSubModules: totalLectures,
                        solvedMcqs,
                        totalMcqs,
                        score: myScore,
                        maxScore: totalPossiblePoints,
                        enrolledCount: totalRanked
                    },
                    modules,
                    announcements,
                    leaderboard,
                    aheadPercent,
                    certificateConfig,
                    settings: {
                        enableLeaderboard: rawSettings.enableLeaderboard !== false,
                        enableHeatmap: rawSettings.enableHeatmap !== false
                    }
                }
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Batch Dashboard Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to load batch dashboard' });
        }
    },
    // 12. Admin: Classroom Overview (All courses with exact enrolled counts, avg progress & certificate configs)
    adminGetClassroomOverview: async (_req, res) => {
        try {
            const [courses, freeLecturesAll, students, orders, allProgress, settingsDoc] = await Promise.all([
                Course.find({ status: { $ne: 'archived' } })
                    .select('title slug category instructor leadFaculty coverImage price status isPublished curriculumSections curriculumSubjects certificateConfig enrolmentCount createdAt')
                    .sort({ sortOrder: 1, createdAt: -1 })
                    .lean(),
                FreeLecture.find({ status: 'Published' })
                    .select('id trackId trackTitle subject facultyName thumbnailUrl points order createdAt')
                    .sort({ order: 1, createdAt: 1 })
                    .lean()
                    .catch(() => []),
                User.find({ role: 'STUDENT' })
                    .select('_id enrolledCourses')
                    .lean()
                    .catch(() => []),
                Order.find({ status: 'SUCCESS' })
                    .select('userId courseId studentEmail')
                    .lean()
                    .catch(() => []),
                WatchProgress.find({})
                    .select('studentId courseId lectureId percentageWatched isCompleted')
                    .lean()
                    .catch(() => []),
                CMSConfig.findOne({ key: 'classroom_settings' }).lean().catch(() => null)
            ]);
            // Map each course identifier -> canonical course _id
            const aliasToCourseId = new Map();
            const lectureCountByCourse = new Map();
            const lectureIdsByCourse = new Map();
            for (const c of courses) {
                const cid = String(c._id);
                aliasToCourseId.set(cid, cid);
                if (c.slug)
                    aliasToCourseId.set(String(c.slug), cid);
                if (c.id)
                    aliasToCourseId.set(String(c.id), cid);
                const lecSet = new Set();
                if (Array.isArray(c.curriculumSections)) {
                    c.curriculumSections.forEach((sec) => {
                        (sec.lectures || []).forEach((l) => lecSet.add(String(l.id || l._id || Math.random())));
                    });
                }
                if (lecSet.size === 0 && Array.isArray(c.curriculumSubjects)) {
                    c.curriculumSubjects.forEach((subj) => {
                        (subj.units || []).forEach((u) => {
                            (u.chapters || []).forEach((ch) => {
                                (ch.lectures || []).forEach((l) => lecSet.add(String(l.id || l._id || Math.random())));
                            });
                        });
                    });
                }
                lectureCountByCourse.set(cid, lecSet.size);
                lectureIdsByCourse.set(cid, lecSet);
            }
            const enrolledStudentsByCourse = new Map();
            const allUniqueEnrolled = new Set();
            const addEnrollment = (courseAlias, studentKey) => {
                const cid = aliasToCourseId.get(String(courseAlias || '').trim());
                if (!cid || !studentKey)
                    return;
                if (!enrolledStudentsByCourse.has(cid))
                    enrolledStudentsByCourse.set(cid, new Set());
                enrolledStudentsByCourse.get(cid).add(studentKey);
                allUniqueEnrolled.add(studentKey);
            };
            const allCourseIds = courses.map((c) => String(c._id));
            for (const s of students) {
                const sid = String(s._id);
                const list = Array.isArray(s.enrolledCourses) ? s.enrolledCourses : [];
                for (const item of list) {
                    const val = typeof item === 'string' ? item : item?.courseId || item?.id || item?._id || '';
                    if (val === 'all-access') {
                        allCourseIds.forEach((cid) => addEnrollment(cid, sid));
                    }
                    else if (val) {
                        addEnrollment(String(val), sid);
                    }
                }
            }
            for (const ord of orders) {
                const key = ord.userId ? String(ord.userId) : String(ord.studentEmail || '').trim().toLowerCase();
                if (ord.courseId && key)
                    addEnrollment(String(ord.courseId), key);
            }
            // Compute average progress & completed counts per course
            const completedByCourseStudent = new Map();
            for (const wp of allProgress) {
                const cid = aliasToCourseId.get(String(wp.courseId || '').trim());
                const sid = String(wp.studentId || '');
                if (!cid || !sid)
                    continue;
                const pct = Number(wp.percentageWatched) || 0;
                if (wp.isCompleted || pct >= 90) {
                    const k = `${cid}::${sid}`;
                    if (!completedByCourseStudent.has(k))
                        completedByCourseStudent.set(k, new Set());
                    completedByCourseStudent.get(k).add(String(wp.lectureId || ''));
                }
            }
            let totalEnrollments = 0;
            let certificatesEnabledCount = 0;
            const courseSummaries = courses.map((c) => {
                const cid = String(c._id);
                const enrolledSet = enrolledStudentsByCourse.get(cid) || new Set();
                const enrolledCount = enrolledSet.size;
                totalEnrollments += enrolledCount;
                const totalLectures = lectureCountByCourse.get(cid) || 0;
                const rawCert = c.certificateConfig || {};
                const minPct = Math.max(1, Math.min(100, Number(rawCert.minProgressPercent) || 100));
                const certEnabled = rawCert.enabled !== false;
                if (certEnabled)
                    certificatesEnabledCount += 1;
                let pctSum = 0;
                let completedStudentsCount = 0;
                if (enrolledCount > 0 && totalLectures > 0) {
                    enrolledSet.forEach((sid) => {
                        const doneCount = completedByCourseStudent.get(`${cid}::${sid}`)?.size || 0;
                        const p = Math.min(100, (doneCount / totalLectures) * 100);
                        pctSum += p;
                        if (p >= minPct)
                            completedStudentsCount += 1;
                    });
                }
                return {
                    id: cid,
                    slug: String(c.slug || cid),
                    title: c.title || 'Untitled Course',
                    category: c.category || 'JEE Main & Advanced',
                    instructor: c.leadFaculty?.name || c.instructor || 'DK Sir',
                    coverImage: c.coverImage || '/img/dk-sir-real.jpg',
                    price: Number(c.price) || 0,
                    courseType: Number(c.price) === 0 ? 'free' : 'paid',
                    status: c.status || 'published',
                    isPublished: c.isPublished !== false,
                    enrolledCount,
                    totalLectures,
                    avgProgressPercent: enrolledCount > 0 ? Number((pctSum / enrolledCount).toFixed(1)) : 0,
                    completedStudentsCount,
                    certificateConfig: {
                        enabled: certEnabled,
                        title: String(rawCert.title || 'Certificate of Completion'),
                        subtitle: String(rawCert.subtitle || 'This is proudly presented to'),
                        bodyText: String(rawCert.bodyText || 'for successfully completing all required modules of'),
                        issuerName: String(rawCert.issuerName || c.leadFaculty?.name || c.instructor || 'Dharmendra Kumar (DK Sir)'),
                        issuerDesignation: String(rawCert.issuerDesignation || 'Founder & Director'),
                        signatureUrl: String(rawCert.signatureUrl || ''),
                        templateImageUrl: String(rawCert.templateImageUrl || ''),
                        minProgressPercent: minPct,
                        brandTagline: String(rawCert.brandTagline || 'DK ACADEMY JEE'),
                        accentColor: String(rawCert.accentColor || '#2563eb'),
                        textColor: String(rawCert.textColor || '#0f172a'),
                        orientation: rawCert.orientation === 'portrait' ? 'portrait' : 'landscape',
                        showLogo: rawCert.showLogo !== false,
                        showDate: rawCert.showDate !== false,
                        showCertificateId: rawCert.showCertificateId !== false,
                        studentNameTopPercent: Math.max(10, Math.min(90, Number(rawCert.studentNameTopPercent) || 48)),
                        studentNameFontSize: Math.max(18, Math.min(96, Number(rawCert.studentNameFontSize) || 44))
                    }
                };
            });
            // Include FreeLecture tracks (grouped by trackId) not already represented in Course collection
            const existingAliases = new Set(aliasToCourseId.keys());
            const freeTrackMap = new Map();
            for (const fl of freeLecturesAll) {
                const tId = String(fl.trackId || '').trim();
                if (!tId || existingAliases.has(tId))
                    continue;
                if (!freeTrackMap.has(tId))
                    freeTrackMap.set(tId, []);
                freeTrackMap.get(tId).push(fl);
            }
            // Preload saved certificate configs for FreeLecture tracks
            const freeTrackIds = Array.from(freeTrackMap.keys());
            const freeCertConfigs = freeTrackIds.length > 0
                ? await CMSConfig.find({ key: { $in: freeTrackIds.map((tid) => `free_cert_config_${tid}`) } })
                    .lean()
                    .catch(() => [])
                : [];
            const freeCertMap = new Map();
            for (const cfg of freeCertConfigs) {
                freeCertMap.set(String(cfg.key || '').replace('free_cert_config_', ''), cfg.data || {});
            }
            freeTrackMap.forEach((lecs, tId) => {
                const first = lecs[0];
                const savedFreeCert = freeCertMap.get(tId) || {};
                const enrolledSet = new Set();
                for (const s of students) {
                    const sid = String(s._id);
                    const list = Array.isArray(s.enrolledCourses) ? s.enrolledCourses : [];
                    if (list.some((item) => String(typeof item === 'string' ? item : item?.courseId || item?.id || '') === tId)) {
                        enrolledSet.add(sid);
                        allUniqueEnrolled.add(sid);
                    }
                }
                const completedByStudent = new Map();
                for (const wp of allProgress) {
                    if (String(wp.courseId || '') !== tId)
                        continue;
                    const sid = String(wp.studentId || '');
                    if (!sid)
                        continue;
                    enrolledSet.add(sid);
                    allUniqueEnrolled.add(sid);
                    if (wp.isCompleted || Number(wp.percentageWatched) >= 90) {
                        if (!completedByStudent.has(sid))
                            completedByStudent.set(sid, new Set());
                        completedByStudent.get(sid).add(String(wp.lectureId || ''));
                    }
                }
                const enrolledCount = enrolledSet.size;
                totalEnrollments += enrolledCount;
                const totalLectures = lecs.length;
                let pctSum = 0;
                let completedStudentsCount = 0;
                const freeMinPct = Math.max(1, Math.min(100, Number(savedFreeCert.minProgressPercent) || 100));
                if (enrolledCount > 0 && totalLectures > 0) {
                    enrolledSet.forEach((sid) => {
                        const p = Math.min(100, ((completedByStudent.get(sid)?.size || 0) / totalLectures) * 100);
                        pctSum += p;
                        if (p >= freeMinPct)
                            completedStudentsCount += 1;
                    });
                }
                courseSummaries.push({
                    id: tId,
                    slug: tId,
                    title: first.trackTitle || first.title || tId,
                    category: first.subject ? `${first.subject} · Free Series` : 'Free Lectures',
                    instructor: first.facultyName || 'Dharmendra Kumar (DK Sir)',
                    coverImage: first.thumbnailUrl || '/img/dk-sir-real.jpg',
                    price: 0,
                    courseType: 'free',
                    status: 'published',
                    isPublished: true,
                    enrolledCount,
                    totalLectures,
                    avgProgressPercent: enrolledCount > 0 ? Number((pctSum / enrolledCount).toFixed(1)) : 0,
                    completedStudentsCount,
                    certificateConfig: {
                        enabled: savedFreeCert.enabled === true,
                        title: String(savedFreeCert.title || 'Certificate of Completion'),
                        subtitle: String(savedFreeCert.subtitle || 'This is proudly presented to'),
                        bodyText: String(savedFreeCert.bodyText || 'for successfully completing all required modules of'),
                        issuerName: String(savedFreeCert.issuerName || first.facultyName || 'Dharmendra Kumar (DK Sir)'),
                        issuerDesignation: String(savedFreeCert.issuerDesignation || 'Founder & Director'),
                        signatureUrl: String(savedFreeCert.signatureUrl || ''),
                        templateImageUrl: String(savedFreeCert.templateImageUrl || ''),
                        minProgressPercent: Math.max(1, Math.min(100, Number(savedFreeCert.minProgressPercent) || 100)),
                        brandTagline: String(savedFreeCert.brandTagline || 'DK ACADEMY JEE'),
                        accentColor: String(savedFreeCert.accentColor || '#1e40af'),
                        textColor: String(savedFreeCert.textColor || '#0f172a'),
                        orientation: savedFreeCert.orientation === 'portrait' ? 'portrait' : 'landscape',
                        showLogo: savedFreeCert.showLogo !== false,
                        showDate: savedFreeCert.showDate !== false,
                        showCertificateId: savedFreeCert.showCertificateId !== false,
                        studentNameTopPercent: Math.max(10, Math.min(90, Number(savedFreeCert.studentNameTopPercent) || 48)),
                        studentNameFontSize: Math.max(18, Math.min(96, Number(savedFreeCert.studentNameFontSize) || 44))
                    }
                });
            });
            const rawSettings = settingsDoc?.data || {};
            res.status(200).json({
                success: true,
                data: {
                    kpis: {
                        totalCourses: courseSummaries.length,
                        totalEnrollments,
                        uniqueEnrolledStudents: allUniqueEnrolled.size,
                        certificatesEnabledCount
                    },
                    courses: courseSummaries,
                    settings: {
                        overviewVideoUrl: String(rawSettings.overviewVideoUrl || ''),
                        enableLeaderboard: rawSettings.enableLeaderboard !== false,
                        enableHeatmap: rawSettings.enableHeatmap !== false
                    }
                }
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Admin Classroom Overview Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to load admin classroom overview' });
        }
    },
    // 13. Admin: Enrolled students roster with real-time score & progress for a specific course
    adminGetCourseEnrolledStudents: async (req, res) => {
        try {
            const courseIdParam = String(req.params.courseId || '').trim();
            if (!courseIdParam) {
                res.status(400).json({ success: false, message: 'Course ID is required' });
                return;
            }
            const isOid = mongoose.Types.ObjectId.isValid(courseIdParam);
            let course = await Course.findOne(isOid
                ? { $or: [{ _id: courseIdParam }, { slug: courseIdParam }, { id: courseIdParam }] }
                : { $or: [{ slug: courseIdParam }, { id: courseIdParam }] }).lean();
            // Fallback: resolve Free Lecture track (e.g. /classroom/batch/free-math-coordinate-geometry)
            if (!course) {
                const freeLectures = await FreeLecture.find({
                    $or: [{ trackId: courseIdParam }, { id: courseIdParam }],
                    status: 'Published'
                })
                    .sort({ order: 1, createdAt: 1 })
                    .lean()
                    .catch(() => []);
                if (freeLectures.length > 0) {
                    const first = freeLectures[0];
                    const resolvedTrackId = String(first.trackId || courseIdParam);
                    course = {
                        _id: resolvedTrackId,
                        id: resolvedTrackId,
                        slug: resolvedTrackId,
                        title: first.trackTitle || first.title || 'Free Lecture Series',
                        category: first.subject ? `${first.subject} · Free Series` : 'Free Lectures',
                        instructor: first.facultyName || 'Dharmendra Kumar (DK Sir)',
                        price: 0,
                        isFree: true,
                        coverImage: first.thumbnailUrl || '/img/dk-sir-real.jpg',
                        curriculumSections: [
                            {
                                id: `track-${resolvedTrackId}`,
                                title: first.trackTitle || 'All Video Lectures',
                                description: first.description || 'Complete free lecture series with practice sheets.',
                                lectures: freeLectures.map((fl, idx) => ({
                                    id: String(fl.id || fl._id || `fl-${idx + 1}`),
                                    title: String(fl.title || `Lecture ${idx + 1}`),
                                    duration: String(fl.duration || '45 min'),
                                    points: Math.max(1, Number(fl.points) || 40),
                                    mcqs: Array.isArray(fl.mcqs) ? fl.mcqs : []
                                }))
                            }
                        ]
                    };
                }
            }
            if (!course) {
                res.status(404).json({ success: false, message: 'Course not found' });
                return;
            }
            const cId = String(course._id);
            const cSlug = String(course.slug || cId);
            const candidateCourseIds = Array.from(new Set([cId, cSlug, ...(course.id ? [String(course.id)] : [])]));
            // Unified item points lookup (Lectures 40 pts + MCQs 10 pts)
            const lecturePointsMap = new Map();
            let maxScore = 0;
            let totalLectures = 0;
            const collectLectures = (lecs) => {
                (lecs || []).forEach((l, idx) => {
                    const id = String(l.id || l._id || `fl-${idx + 1}`);
                    const pts = Math.max(1, Number(l.points) || 40);
                    if (id && !lecturePointsMap.has(id)) {
                        lecturePointsMap.set(id, { pts, isLecture: true });
                        maxScore += pts;
                        totalLectures += 1;
                    }
                    if (Array.isArray(l.mcqs)) {
                        l.mcqs.forEach((m, mIdx) => {
                            const mid = String(m.id || `${id}-mcq-${mIdx}`);
                            const mPts = Math.max(1, Number(m.points) || 10);
                            if (mid && !lecturePointsMap.has(mid)) {
                                lecturePointsMap.set(mid, { pts: mPts, isLecture: false });
                                maxScore += mPts;
                            }
                        });
                    }
                });
            };
            if (Array.isArray(course.curriculumSections) && course.curriculumSections.length > 0) {
                course.curriculumSections.forEach((s) => collectLectures(s.lectures));
            }
            else if (Array.isArray(course.curriculumSubjects)) {
                course.curriculumSubjects.forEach((subj) => {
                    (subj.units || []).forEach((u) => {
                        (u.chapters || []).forEach((ch) => collectLectures(ch.lectures));
                    });
                });
            }
            const [directUsers, paidOrders, progressRows] = await Promise.all([
                User.find({
                    role: 'STUDENT',
                    $or: [
                        { enrolledCourses: { $in: candidateCourseIds } },
                        { 'enrolledCourses.courseId': { $in: candidateCourseIds } },
                        { 'enrolledCourses.id': { $in: candidateCourseIds } },
                        { enrolledCourses: 'all-access' }
                    ]
                })
                    .select('name email phone studentId avatarUrl createdAt')
                    .lean()
                    .catch(() => []),
                Order.find({
                    status: 'SUCCESS',
                    courseId: { $in: candidateCourseIds }
                })
                    .select('userId studentName studentEmail studentPhone createdAt')
                    .lean()
                    .catch(() => []),
                WatchProgress.find({ courseId: { $in: candidateCourseIds } })
                    .select('studentId lectureId percentageWatched isCompleted lastWatchedAt')
                    .lean()
                    .catch(() => [])
            ]);
            const rosterMap = new Map();
            for (const u of directUsers) {
                const sid = String(u._id);
                rosterMap.set(sid, {
                    userId: sid,
                    studentId: u.studentId || '',
                    name: u.name || 'Student',
                    email: u.email || '',
                    phone: u.phone || '',
                    avatarUrl: u.avatarUrl || '',
                    enrolledAt: new Date(u.createdAt || Date.now()).toISOString()
                });
            }
            for (const ord of paidOrders) {
                const sid = ord.userId ? String(ord.userId) : String(ord.studentEmail || '').toLowerCase();
                if (!sid)
                    continue;
                const ordDate = new Date(ord.createdAt || Date.now()).toISOString();
                const existing = rosterMap.get(sid);
                if (existing) {
                    if (ordDate < existing.enrolledAt)
                        existing.enrolledAt = ordDate;
                }
                else {
                    rosterMap.set(sid, {
                        userId: sid,
                        studentId: '',
                        name: ord.studentName || 'Student',
                        email: ord.studentEmail || '',
                        phone: ord.studentPhone || '',
                        avatarUrl: '',
                        enrolledAt: ordDate
                    });
                }
            }
            // Compute progress per student
            const byStudentLec = new Map();
            for (const wp of progressRows) {
                const sid = String(wp.studentId || '');
                const lecId = String(wp.lectureId || '');
                if (!sid || !lecId)
                    continue;
                const rawPct = Number(wp.percentageWatched);
                const derivedPct = (!Number.isFinite(rawPct) || rawPct <= 0) &&
                    Number(wp.totalDurationSeconds) > 0 &&
                    Number(wp.lastPositionSeconds) > 0
                    ? Math.round((Number(wp.lastPositionSeconds) / Number(wp.totalDurationSeconds)) * 100)
                    : rawPct;
                const pct = Math.max(0, Math.min(100, Number.isFinite(derivedPct) ? derivedPct : 0));
                const done = Boolean(wp.isCompleted || pct >= 90);
                const dt = wp.lastWatchedAt ? new Date(wp.lastWatchedAt) : null;
                if (!byStudentLec.has(sid))
                    byStudentLec.set(sid, new Map());
                const map = byStudentLec.get(sid);
                const prev = map.get(lecId);
                if (!prev || pct > prev.pct || (done && !prev.isCompleted)) {
                    map.set(lecId, { pct: done ? 100 : pct, isCompleted: done, lastWatchedAt: dt });
                }
            }
            // Also include any student who has WatchProgress in this course/track so table count === modal roster count
            const missingProgressUserIds = [];
            for (const wp of progressRows) {
                const sid = String(wp.studentId || '').trim();
                if (sid && !rosterMap.has(sid) && mongoose.Types.ObjectId.isValid(sid)) {
                    if (!missingProgressUserIds.includes(sid))
                        missingProgressUserIds.push(sid);
                }
            }
            if (missingProgressUserIds.length > 0) {
                const extraUsers = await User.find({ _id: { $in: missingProgressUserIds } })
                    .select('name email phone studentId avatarUrl createdAt')
                    .lean()
                    .catch(() => []);
                for (const u of extraUsers) {
                    const sid = String(u._id);
                    rosterMap.set(sid, {
                        userId: sid,
                        studentId: u.studentId || '',
                        name: u.name || 'Student',
                        email: u.email || '',
                        phone: u.phone || '',
                        avatarUrl: u.avatarUrl || '',
                        enrolledAt: new Date(u.createdAt || Date.now()).toISOString()
                    });
                }
            }
            const freeCertDocForRoster = !course.certificateConfig
                ? await CMSConfig.findOne({ key: `free_cert_config_${cSlug}` }).lean().catch(() => null)
                : null;
            const effectiveRosterCert = course.certificateConfig || freeCertDocForRoster?.data || {};
            const certMinPct = Math.max(1, Math.min(100, Number(effectiveRosterCert.minProgressPercent) || 100));
            const certEnabled = course.certificateConfig ? effectiveRosterCert.enabled !== false : effectiveRosterCert.enabled === true;
            const studentsList = Array.from(rosterMap.values()).map((entry) => {
                const lecMap = byStudentLec.get(entry.userId);
                let score = 0;
                let completedLectures = 0;
                let lastWatchedAt = null;
                if (lecMap) {
                    lecMap.forEach((v, lecId) => {
                        const item = lecturePointsMap.get(lecId);
                        if (!item)
                            return; // Ignore stale/unknown IDs so score never exceeds maxScore
                        if (v.isCompleted) {
                            if (item.isLecture)
                                completedLectures += 1;
                            score += item.pts;
                        }
                        else {
                            score += Math.round((item.pts * v.pct) / 100);
                        }
                        if (v.lastWatchedAt && (!lastWatchedAt || v.lastWatchedAt > lastWatchedAt)) {
                            lastWatchedAt = v.lastWatchedAt;
                        }
                    });
                }
                const progressPercent = maxScore > 0 ? Math.min(100, Number(((score / maxScore) * 100).toFixed(1))) : 0;
                return {
                    ...entry,
                    score,
                    maxScore,
                    completedLectures,
                    totalLectures,
                    progressPercent,
                    isCertificateEligible: certEnabled && progressPercent >= certMinPct,
                    lastWatchedAt: lastWatchedAt ? lastWatchedAt.toISOString() : null
                };
            });
            studentsList.sort((a, b) => {
                if (b.score !== a.score)
                    return b.score - a.score;
                return a.name.localeCompare(b.name);
            });
            const rankedStudents = studentsList.map((s, idx) => ({ ...s, rank: idx + 1 }));
            res.status(200).json({
                success: true,
                data: {
                    course: { id: cId, slug: cSlug, title: course.title, totalLectures, maxScore },
                    students: rankedStudents
                }
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Admin Course Students Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to load enrolled students' });
        }
    },
    // 14. Admin: Update course certificate configuration
    adminUpdateCourseCertificate: async (req, res) => {
        try {
            const courseIdParam = String(req.params.courseId || '').trim();
            if (!courseIdParam) {
                res.status(400).json({ success: false, message: 'Course ID is required' });
                return;
            }
            const certSchema = z.object({
                enabled: z.boolean().default(true),
                title: z.string().trim().min(2).max(120).default('Certificate of Completion'),
                subtitle: z.string().trim().max(180).default('This is proudly presented to'),
                bodyText: z.string().trim().max(240).optional().default('for successfully completing all required modules of'),
                issuerName: z.string().trim().min(2).max(120).default('Dharmendra Kumar (DK Sir)'),
                issuerDesignation: z.string().trim().max(120).default('Founder & Director'),
                signatureUrl: z.string().trim().max(1024).optional().default(''),
                templateImageUrl: z.string().trim().max(1024).optional().default(''),
                minProgressPercent: z.coerce.number().min(1).max(100).default(100),
                brandTagline: z.string().trim().max(80).default('DK ACADEMY JEE'),
                accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).optional().default('#2563eb'),
                textColor: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).optional().default('#0f172a'),
                orientation: z.enum(['landscape', 'portrait']).optional().default('landscape'),
                showLogo: z.boolean().optional().default(true),
                showDate: z.boolean().optional().default(true),
                showCertificateId: z.boolean().optional().default(true),
                studentNameTopPercent: z.coerce.number().min(10).max(90).optional().default(48),
                studentNameFontSize: z.coerce.number().min(18).max(96).optional().default(44)
            });
            const parsed = certSchema.safeParse(req.body || {});
            if (!parsed.success) {
                res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || 'Invalid certificate configuration' });
                return;
            }
            const isOid = mongoose.Types.ObjectId.isValid(courseIdParam);
            let course = await Course.findOneAndUpdate(isOid
                ? { $or: [{ _id: courseIdParam }, { slug: courseIdParam }, { id: courseIdParam }] }
                : { $or: [{ slug: courseIdParam }, { id: courseIdParam }] }, { $set: { certificateConfig: parsed.data } }, { new: true }).select('title slug certificateConfig');
            let resolvedCourseId = course ? String(course._id) : '';
            let resolvedCourseTitle = course ? String(course.title) : '';
            // Support FreeLecture tracks (persist certificate config in CMSConfig so signature/design updates apply to old & new certificates!)
            if (!course) {
                const fl = await FreeLecture.findOne({ trackId: courseIdParam }).select('trackTitle title').lean().catch(() => null);
                if (!fl) {
                    res.status(404).json({ success: false, message: 'Course not found' });
                    return;
                }
                await CMSConfig.findOneAndUpdate({ key: `free_cert_config_${courseIdParam}` }, { $set: { data: parsed.data, updatedBy: req.user?.name || req.user?.email || 'Admin' } }, { upsert: true, new: true });
                resolvedCourseId = courseIdParam;
                resolvedCourseTitle = String(fl.trackTitle || fl.title || courseIdParam);
            }
            // Sync updated issuer details to any already-issued Certificate docs so /verify/:id reflects latest details too
            if (resolvedCourseId) {
                await Certificate.updateMany({ courseId: { $in: [resolvedCourseId, courseIdParam] } }, {
                    $set: {
                        issuerName: parsed.data.issuerName,
                        issuerDesignation: parsed.data.issuerDesignation
                    }
                }).catch(() => { });
            }
            res.status(200).json({
                success: true,
                message: `Certificate configuration updated for ${resolvedCourseTitle} (applies to existing & new certificates)`,
                data: parsed.data
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Admin Update Certificate Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to update certificate configuration' });
        }
    },
    // 15. Admin: Save global Classroom settings (Platform Overview Video, Leaderboard & Heatmap toggles)
    adminUpdateClassroomSettings: async (req, res) => {
        try {
            const settingsSchema = z.object({
                overviewVideoUrl: z.string().trim().max(1024).optional().default(''),
                enableLeaderboard: z.boolean().default(true),
                enableHeatmap: z.boolean().default(true)
            });
            const parsed = settingsSchema.safeParse(req.body || {});
            if (!parsed.success) {
                res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || 'Invalid classroom settings' });
                return;
            }
            const updated = await CMSConfig.findOneAndUpdate({ key: 'classroom_settings' }, {
                $set: {
                    data: parsed.data,
                    updatedBy: req.user?.name || req.user?.email || 'Admin'
                }
            }, { upsert: true, new: true }).lean();
            res.status(200).json({
                success: true,
                message: 'Classroom settings saved successfully',
                data: updated?.data || parsed.data
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Admin Update Classroom Settings Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to save classroom settings' });
        }
    },
    // 15b. Public/Student: Read non-sensitive Classroom settings (overview video, leaderboard/heatmap flags)
    getPublicClassroomSettings: async (_req, res) => {
        try {
            const settingsDoc = await CMSConfig.findOne({ key: 'classroom_settings' }).lean().catch(() => null);
            const raw = settingsDoc?.data || {};
            res.status(200).json({
                success: true,
                data: {
                    overviewVideoUrl: String(raw.overviewVideoUrl || '').trim(),
                    enableLeaderboard: raw.enableLeaderboard !== false,
                    enableHeatmap: raw.enableHeatmap !== false
                }
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Get Classroom Settings Error]');
            res.status(500).json({ success: false, message: 'Failed to load classroom settings' });
        }
    },
    // 16. Public: Verify issued Certificate by Certificate ID (no auth required)
    verifyCertificate: async (req, res) => {
        try {
            const rawId = String(req.params.certificateId || '').trim().toUpperCase();
            if (!rawId || rawId.length < 6 || rawId.length > 64 || !/^[A-Z0-9-]+$/.test(rawId)) {
                res.status(400).json({
                    success: false,
                    valid: false,
                    message: 'Please enter a valid Certificate ID (e.g. DKA-2026-JEE2-8F4A).'
                });
                return;
            }
            const cert = await Certificate.findOne({ certificateId: rawId })
                .select('certificateId studentName courseTitle courseSlug issuerName issuerDesignation progressPercent score maxScore issuedAt isRevoked revokedReason')
                .lean();
            if (!cert) {
                res.status(404).json({
                    success: false,
                    valid: false,
                    message: 'No certificate found with this ID. Please double-check the Certificate ID.'
                });
                return;
            }
            res.status(200).json({
                success: true,
                valid: !cert.isRevoked,
                revoked: Boolean(cert.isRevoked),
                certificate: {
                    certificateId: cert.certificateId,
                    studentName: cert.studentName,
                    courseTitle: cert.courseTitle,
                    courseSlug: cert.courseSlug,
                    issuerName: cert.issuerName,
                    issuerDesignation: cert.issuerDesignation,
                    progressPercent: cert.progressPercent,
                    score: cert.score,
                    maxScore: cert.maxScore,
                    issuedAt: cert.issuedAt,
                    revokedReason: cert.isRevoked ? cert.revokedReason || 'Revoked by administrator' : ''
                }
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Verify Certificate Error]');
            res.status(500).json({ success: false, valid: false, message: 'Unable to verify certificate right now.' });
        }
    },
    // 17. Admin: List Batch Announcements
    adminGetBatchAnnouncements: async (_req, res) => {
        try {
            const items = await BatchAnnouncement.find({}).sort({ createdAt: -1 }).limit(100).lean();
            res.status(200).json({ success: true, data: items });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Admin Get Batch Announcements Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to load announcements' });
        }
    },
    // 18. Admin: Create Batch Announcement & broadcast real-time via WebSocket
    adminCreateBatchAnnouncement: async (req, res) => {
        try {
            const schema = z.object({
                courseId: z.string().trim().min(1, 'Please select a course'),
                courseTitle: z.string().trim().max(180).optional().default('All Courses'),
                title: z.string().trim().min(2, 'Title is required').max(160),
                message: z.string().trim().min(2, 'Message is required').max(2000),
                priority: z.enum(['normal', 'important', 'urgent']).optional().default('normal')
            });
            const parsed = schema.safeParse(req.body || {});
            if (!parsed.success) {
                res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || 'Invalid announcement data' });
                return;
            }
            const created = await BatchAnnouncement.create({
                ...parsed.data,
                createdBy: req.user?.name || req.user?.email || 'DK Academy Admin'
            });
            // Real-time WebSocket broadcast to all connected students
            broadcastAnnouncement({
                id: String(created._id),
                courseId: created.courseId,
                courseTitle: created.courseTitle,
                title: created.title,
                message: created.message,
                priority: created.priority,
                createdBy: created.createdBy,
                timestamp: created.createdAt.toISOString(),
                link: created.courseId !== 'all' ? `/classroom/batch/${encodeURIComponent(created.courseId)}` : '/classroom'
            });
            res.status(201).json({
                success: true,
                message: 'Announcement published & sent live to students!',
                data: created
            });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Admin Create Batch Announcement Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to publish announcement' });
        }
    },
    // 19. Admin: Delete Batch Announcement
    adminDeleteBatchAnnouncement: async (req, res) => {
        try {
            const id = String(req.params.id || '').trim();
            if (!mongoose.Types.ObjectId.isValid(id)) {
                res.status(400).json({ success: false, message: 'Invalid announcement ID' });
                return;
            }
            await BatchAnnouncement.findByIdAndDelete(id);
            res.status(200).json({ success: true, message: 'Announcement deleted' });
        }
        catch (error) {
            logger.error({ err: error?.message || error }, '[Admin Delete Batch Announcement Error]');
            res.status(500).json({ success: false, message: error.message || 'Failed to delete announcement' });
        }
    },
    // 17. Hardened Google Drive Video Stream Proxy (Range streaming, SSRF guard, zero RAM buffering)
    streamGoogleDriveVideo: async (req, res) => {
        const fileId = String(req.params.fileId || '').trim();
        if (!/^[a-zA-Z0-9_-]{10,80}$/.test(fileId)) {
            res.status(400).json({
                success: false,
                code: 'INVALID_DRIVE_FILE_ID',
                message: 'Invalid Google Drive file ID format.'
            });
            return;
        }
        // Auth check: allow logged-in users (cookie/Bearer) OR public free-preview lectures containing this fileId
        if (!req.user) {
            try {
                const isFreePreview = await FreeLecture.exists({
                    isFree: true,
                    status: 'Published',
                    videoUrl: { $regex: fileId, $options: 'i' }
                });
                if (!isFreePreview) {
                    res.status(401).json({
                        success: false,
                        code: 'AUTH_REQUIRED',
                        message: 'Authentication required to stream this video.'
                    });
                    return;
                }
            }
            catch {
                res.status(401).json({
                    success: false,
                    code: 'AUTH_REQUIRED',
                    message: 'Authentication required to stream this video.'
                });
                return;
            }
        }
        const isAllowedGoogleHost = (rawUrl) => {
            try {
                const parsed = new URL(rawUrl);
                if (parsed.protocol !== 'https:')
                    return false;
                const h = parsed.hostname.toLowerCase();
                return h === 'google.com' || h.endsWith('.google.com') || h.endsWith('.googleusercontent.com');
            }
            catch {
                return false;
            }
        };
        const abortController = new AbortController();
        let clientClosed = false;
        let activeStream = null;
        const cleanupUpstream = () => {
            clientClosed = true;
            try {
                abortController.abort();
            }
            catch { }
            if (activeStream && !activeStream.destroyed) {
                activeStream.destroy();
            }
        };
        // IMPORTANT (Node.js 18+): Never listen to req.on('close') for GET requests — it fires immediately
        // when the empty request body finishes, aborting the upstream Google Drive stream prematurely.
        // Use res.on('close') checked against !res.writableEnded to detect true client disconnects/seeks.
        res.on('close', () => {
            if (!res.writableEnded)
                cleanupUpstream();
        });
        const upstreamHeaders = {
            'User-Agent': 'Mozilla/5.0 (compatible; DKAcademyStreamProxy/1.0)',
            Accept: '*/*'
        };
        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === 'string' && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
            upstreamHeaders.Range = rangeHeader.trim();
        }
        const candidateUrls = [
            `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
            `https://drive.google.com/uc?export=download&confirm=t&id=${encodeURIComponent(fileId)}`
        ];
        const fetchWithSafeRedirects = async (startUrl) => {
            let currentUrl = startUrl;
            for (let hop = 0; hop < 6; hop++) {
                if (clientClosed)
                    return null;
                if (!isAllowedGoogleHost(currentUrl))
                    return null;
                const upstream = await fetch(currentUrl, {
                    method: 'GET',
                    headers: upstreamHeaders,
                    redirect: 'manual',
                    signal: abortController.signal
                });
                if (upstream.status >= 300 && upstream.status < 400) {
                    const location = upstream.headers.get('location');
                    try {
                        await upstream.body?.cancel();
                    }
                    catch { }
                    if (!location)
                        return null;
                    const nextUrl = new URL(location, currentUrl).toString();
                    if (!isAllowedGoogleHost(nextUrl))
                        return null;
                    currentUrl = nextUrl;
                    continue;
                }
                return upstream;
            }
            return null;
        };
        try {
            let selectedRes = null;
            for (const startUrl of candidateUrls) {
                if (clientClosed)
                    return;
                let candidate = null;
                try {
                    candidate = await fetchWithSafeRedirects(startUrl);
                }
                catch (err) {
                    if (clientClosed || abortController.signal.aborted)
                        return;
                    continue;
                }
                if (!candidate)
                    continue;
                const ct = String(candidate.headers.get('content-type') || '').toLowerCase();
                // Reject HTML quota/login/virus-scan pages so frontend falls back cleanly to iframe
                if (ct.includes('text/html') || ct.includes('application/xhtml')) {
                    try {
                        await candidate.body?.cancel();
                    }
                    catch { }
                    continue;
                }
                if (candidate.status === 416) {
                    try {
                        await candidate.body?.cancel();
                    }
                    catch { }
                    const cr = candidate.headers.get('content-range');
                    if (cr)
                        res.setHeader('Content-Range', cr);
                    res.status(416).end();
                    return;
                }
                if ((candidate.ok || candidate.status === 206) && candidate.body) {
                    selectedRes = candidate;
                    break;
                }
                try {
                    await candidate.body?.cancel();
                }
                catch { }
            }
            if (clientClosed)
                return;
            if (!selectedRes || !selectedRes.body) {
                if (!res.headersSent) {
                    res.status(502).json({
                        success: false,
                        code: 'DRIVE_UNAVAILABLE',
                        message: 'Google Drive stream unavailable'
                    });
                }
                return;
            }
            const rawContentType = String(selectedRes.headers.get('content-type') || '').trim();
            const contentType = !rawContentType || rawContentType.toLowerCase().includes('octet-stream')
                ? 'video/mp4'
                : rawContentType;
            const contentLength = selectedRes.headers.get('content-length');
            const contentRange = selectedRes.headers.get('content-range');
            res.status(selectedRes.status === 206 ? 206 : 200);
            res.setHeader('Content-Type', contentType);
            if (contentLength)
                res.setHeader('Content-Length', contentLength);
            if (contentRange)
                res.setHeader('Content-Range', contentRange);
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            activeStream = Readable.fromWeb(selectedRes.body);
            activeStream.on('error', (streamErr) => {
                if (!clientClosed) {
                    logger.warn({ err: streamErr?.message || streamErr, fileId }, '[Drive Stream Proxy] Stream error');
                }
                if (!res.headersSent) {
                    res.status(502).json({
                        success: false,
                        code: 'DRIVE_UNAVAILABLE',
                        message: 'Google Drive stream interrupted'
                    });
                }
                else if (!res.writableEnded) {
                    res.end();
                }
            });
            activeStream.pipe(res);
        }
        catch (error) {
            if (clientClosed || abortController.signal.aborted)
                return;
            logger.warn({ err: error?.message || error, fileId }, '[Drive Stream Proxy Error]');
            if (!res.headersSent) {
                res.status(502).json({
                    success: false,
                    code: 'DRIVE_UNAVAILABLE',
                    message: 'Google Drive stream unavailable'
                });
            }
        }
    }
};
