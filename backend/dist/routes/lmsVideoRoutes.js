import { Router } from 'express';
import { lmsVideoController } from '../controllers/lmsVideoController.js';
import { protect, authorize } from '../middlewares/authMiddleware.js';
import { uploadRawVideo, uploadVideoChunk } from '../middlewares/videoUploadMiddleware.js';
import { createDistributedRateLimiter } from '../middlewares/securityMiddleware.js';
const router = Router();
// Distributed Redis rate limiter for upload endpoint (fail-closed)
const uploadLimiter = createDistributedRateLimiter({
    prefix: 'rl:lms_upload:',
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 30, // 30 video upload initiations per 15 min
    failurePolicy: 'fail-closed',
    message: { success: false, message: 'Too many upload attempts, please try again later.' }
});
// Higher ceiling for resumable chunked uploads (a 2GB video at 5MB/chunk = ~400 chunks)
const chunkUploadLimiter = createDistributedRateLimiter({
    prefix: 'rl:lms_chunk:',
    windowMs: 15 * 60 * 1000,
    max: 600,
    failurePolicy: 'degraded-pass',
    message: { success: false, message: 'Too many video chunk upload requests, please retry shortly.' }
});
// Distributed Redis rate limiter for playback tokens (fail-closed)
const tokenLimiter = createDistributedRateLimiter({
    prefix: 'rl:lms_token:',
    windowMs: 1 * 60 * 1000, // 1 minute
    max: 60, // 60 token generation requests per min
    failurePolicy: 'fail-closed',
    message: { success: false, message: 'Too many playback token requests. Rate limit exceeded.' }
});
// 1. Video Upload (Admin / Teacher / Super Admin / CMS Manager)
router.post('/upload', uploadLimiter, protect, authorize('ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER'), uploadRawVideo.single('video'), lmsVideoController.uploadVideo);
// 2. Resumable Chunked Upload (for large videos / network-fail resilience)
router.post('/upload/chunk', chunkUploadLimiter, protect, authorize('ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER'), uploadVideoChunk.single('chunk'), lmsVideoController.uploadChunk);
// 3. Playback Token Generation (Feature A & B)
router.post('/playback-token', tokenLimiter, protect, lmsVideoController.getPlaybackToken);
// 4. Secure HLS Streaming (Token verified in controller; scoped cross-origin policy for media elements)
router.use('/stream', (_req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
});
router.get('/stream/:videoId/master.m3u8', lmsVideoController.streamMasterPlaylist);
router.get('/stream/:videoId/:assetName', (req, res, next) => {
    const assetName = String(req.params.assetName);
    if (assetName.endsWith('.m3u8')) {
        req.params.playlistName = assetName;
        return lmsVideoController.streamVariantPlaylist(req, res);
    }
    else if (assetName.endsWith('.ts')) {
        req.params.segmentName = assetName;
        return lmsVideoController.streamSegment(req, res);
    }
    next();
});
// 5. Session and Device Controls (Feature D)
router.post('/session/heartbeat', protect, lmsVideoController.sessionHeartbeat);
router.post('/session/revoke', protect, authorize('ADMIN', 'SUPER_ADMIN'), lmsVideoController.revokeSession);
// 6. Learning Progress & Notes Tracking (Feature E)
router.post('/progress/update', protect, lmsVideoController.updateProgress);
router.get('/progress/:courseId', protect, lmsVideoController.getCourseProgress);
router.get('/notes/:courseId/:lectureId', protect, lmsVideoController.getLectureNotes);
router.post('/notes/save', protect, lmsVideoController.saveLectureNotes);
// 7. Video Management (Super Admin & Teacher Dashboard)
router.get('/videos', protect, authorize('ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER'), lmsVideoController.getVideos);
router.get('/videos/:id/status', protect, authorize('ADMIN', 'SUPER_ADMIN', 'TEACHER', 'CMS_MANAGER'), lmsVideoController.getVideoStatus);
export default router;
