import mongoose from 'mongoose';
import { Video } from '../models/Video.js';
import { Course } from '../models/Course.js';
import { WatchProgress } from '../models/WatchProgress.js';
import { PlaybackSession } from '../models/PlaybackSession.js';
import { videoTranscodeService } from '../services/videoTranscodeService.js';
import path from 'path';
import fs from 'fs';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { signHlsPlaybackToken, verifyHlsPlaybackToken } from '../utils/jwt.js';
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
    positionSeconds: z.number().min(0),
    durationSeconds: z.number().min(0)
});
export const lectureNotesSchema = z.object({
    courseId: z.string().min(1),
    lectureId: z.string().min(1),
    notes: z.string().max(50000, 'Notes exceed maximum length')
});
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
            console.error('[Upload Video Error]:', error);
            res.status(500).json({ success: false, message: error.message || 'Video upload failed' });
        }
    },
    // 2. Resumable Chunked Upload (Tus / Multipart Chunk handler)
    uploadChunk: async (req, res) => {
        try {
            const { uploadId, chunkIndex, totalChunks, originalName, metadataStr } = req.body;
            const file = req.file;
            if (!uploadId || chunkIndex === undefined || !totalChunks || !file) {
                res.status(400).json({ success: false, message: 'Missing chunk upload parameters' });
                return;
            }
            const index = parseInt(chunkIndex, 10);
            const total = parseInt(totalChunks, 10);
            const safeUploadId = path.basename(String(uploadId)).replace(/[^a-zA-Z0-9_-]/g, '');
            if (!safeUploadId || isNaN(index) || isNaN(total) || index < 0 || total < 1 || index >= total) {
                if (file.path && fs.existsSync(file.path))
                    fs.unlinkSync(file.path);
                res.status(400).json({ success: false, message: 'Invalid chunk uploadId or indices' });
                return;
            }
            const baseChunkDir = path.resolve(process.cwd(), 'storage', 'private', 'chunks');
            const tempDir = path.join(baseChunkDir, safeUploadId);
            if (!path.resolve(tempDir).startsWith(baseChunkDir + path.sep)) {
                if (file.path && fs.existsSync(file.path))
                    fs.unlinkSync(file.path);
                res.status(400).json({ success: false, message: 'Invalid chunk directory' });
                return;
            }
            if (!fs.existsSync(tempDir))
                fs.mkdirSync(tempDir, { recursive: true });
            const chunkFilePath = path.join(tempDir, `chunk_${index}`);
            fs.renameSync(file.path, chunkFilePath);
            const metaPath = path.join(tempDir, 'meta.json');
            let uploadMetadata = {};
            if (metadataStr) {
                try {
                    uploadMetadata = JSON.parse(metadataStr);
                }
                catch (_) { }
            }
            if (!fs.existsSync(metaPath)) {
                try {
                    fs.writeFileSync(metaPath, JSON.stringify({
                        totalChunks: total,
                        originalName: originalName || 'video.mp4',
                        metadata: uploadMetadata
                    }), 'utf8');
                }
                catch (_) { }
            }
            // Check chunks on disk (shared across cluster worker processes)
            const existingChunks = fs.readdirSync(tempDir).filter((f) => f.startsWith('chunk_'));
            // Check if all chunks have arrived
            if (existingChunks.length >= total) {
                let metaJson = { totalChunks: total, originalName: originalName || 'video.mp4', metadata: uploadMetadata };
                try {
                    if (fs.existsSync(metaPath)) {
                        metaJson = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                    }
                }
                catch (_) { }
                const uploadState = {
                    totalChunks: total,
                    originalName: metaJson.originalName,
                    metadata: metaJson.metadata || {}
                };
                // Reassemble chunks and wait for writeStream flush before transcoding
                const rawDir = path.join(process.cwd(), 'storage', 'private', 'raw-videos');
                if (!fs.existsSync(rawDir))
                    fs.mkdirSync(rawDir, { recursive: true });
                const videoId = new (await import('mongoose')).default.Types.ObjectId().toString();
                const extension = path.extname(path.basename(metaJson.originalName || 'video.mp4')) || '.mp4';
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
            console.error('[Resumable Chunk Upload Error]:', error);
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
            // 2. Check if lecture is free preview
            if (!hasAccess && course) {
                for (const section of course.curriculumSections || []) {
                    const lecture = section.lectures?.find((l) => l.id === lectureId);
                    if (lecture && lecture.isFreePreview) {
                        hasAccess = true;
                        break;
                    }
                }
            }
            // 3. Check if student is enrolled in the course
            if (!hasAccess && user.enrolledCourses) {
                const enrolled = user.enrolledCourses.some((cId) => cId.toString() === courseId || (course && cId.toString() === course._id.toString()));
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
            console.error('[Playback Token Error]:', error);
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
            console.error('[Stream Master Error]:', error);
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
            console.error('[Stream Variant Error]:', error);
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
            console.error('[Stream Segment Error]:', error);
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
                    const enrolled = (user.enrolledCourses || []).some((cId) => String(cId) === courseId || String(cId) === String(course._id) || String(cId) === course.slug || String(cId) === 'all-access');
                    const isFreeLec = (course.curriculumSections || []).some((sec) => (sec.lectures || []).some((l) => l.id === lectureId && (l.isFreePreview || l.isFree || l.isPreview)));
                    if (!enrolled && !isFreeLec) {
                        res.status(403).json({ success: false, message: 'Enrollment required to update progress for this course' });
                        return;
                    }
                }
            }
            const percentage = durationSeconds > 0 ? Math.min(100, Math.round((positionSeconds / durationSeconds) * 100)) : 0;
            const isCompleted = percentage >= 90;
            const progress = await WatchProgress.findOneAndUpdate({ studentId: user._id, courseId, lectureId }, {
                $set: {
                    videoId: videoId || undefined,
                    lastPositionSeconds: positionSeconds,
                    totalDurationSeconds: durationSeconds,
                    percentageWatched: percentage,
                    isCompleted: isCompleted,
                    lastWatchedAt: new Date(),
                    ...(isCompleted ? { completedAt: new Date() } : {})
                },
                $inc: { watchHistoryCount: 1 }
            }, { upsert: true, returnDocument: 'after' });
            res.status(200).json({ success: true, data: progress });
        }
        catch (error) {
            console.error('[Progress Update Error]:', error);
            res.status(500).json({ success: false, message: error.message });
        }
    },
    // 9. Fetch Progress for all Lectures in a Course (Feature E)
    getCourseProgress: async (req, res) => {
        try {
            const user = req.user;
            const { courseId } = req.params;
            if (!user) {
                res.status(401).json({ success: false, message: 'Unauthorized' });
                return;
            }
            const roleUpper = String(user.role || '').toUpperCase();
            const isStaff = ['ADMIN', 'SUPER_ADMIN', 'CMS_MANAGER', 'LEAD_MANAGER', 'TEACHER', 'DIRECTOR'].includes(roleUpper);
            if (!isStaff) {
                const cIdStr = String(courseId);
                const cQuery = mongoose.Types.ObjectId.isValid(cIdStr)
                    ? { $or: [{ _id: cIdStr }, { slug: cIdStr }] }
                    : { slug: cIdStr };
                const course = await Course.findOne(cQuery).select('_id slug price isFree').lean().catch(() => null);
                if (course && Number(course.price) > 0 && !course.isFree) {
                    const enrolled = (user.enrolledCourses || []).some((cId) => String(cId) === cIdStr || String(cId) === String(course._id) || String(cId) === course.slug || String(cId) === 'all-access');
                    if (!enrolled) {
                        res.status(403).json({ success: false, message: 'Enrollment required to access progress for this course' });
                        return;
                    }
                }
            }
            const progressRecords = await WatchProgress.find({ studentId: user._id, courseId });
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
            if (courseId)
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
            const { id } = req.params;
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
    }
};
