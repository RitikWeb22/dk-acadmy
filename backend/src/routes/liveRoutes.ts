import { Router } from 'express';
import { z } from 'zod';
import {
  getLiveToken,
  getLiveSessions,
  startLiveSession,
  endLiveSession,
  getLiveSessionById,
  connectLectureLive,
  disconnectLectureLive,
  getCourseLiveStatuses,
  updateLiveModeration,
  publishLiveRecording,
  notifyLiveStartingSoon
} from '../controllers/liveController.js';
import { protect, authorize, optionalProtect } from '../middlewares/authMiddleware.js';
import { validate } from '../middlewares/validateMiddleware.js';
import { aiActionLimiter } from '../middlewares/securityMiddleware.js';

const router = Router();

const tokenSchema = z
  .object({
    roomId: z.string().trim().min(1, 'Room ID is required'),
    userId: z.string().trim().optional(),
    role: z.string().trim().min(1, 'Role is required'),
    userName: z.string().trim().optional(),
    batchId: z.string().trim().optional()
  })
  .strict();

const createSessionSchema = z
  .object({
    roomId: z.string().trim().min(1, 'Room ID is required'),
    title: z.string().trim().min(1, 'Title is required'),
    subject: z.string().trim().optional(),
    teacherName: z.string().trim().optional(),
    batchId: z.string().trim().optional(),
    scheduledStart: z.string().optional()
  })
  .strict();

// 1. Role-based LiveKit Token Generator
router.post('/token', aiActionLimiter, optionalProtect, validate({ body: tokenSchema }), getLiveToken);

// 2. Live Session Management (Protected)
router.get('/sessions', protect, getLiveSessions);
router.post(
  '/sessions',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'TEACHER'),
  validate({ body: createSessionSchema }),
  startLiveSession
);
router.get('/sessions/:roomId', protect, getLiveSessionById);
router.post('/sessions/:roomId/end', protect, authorize('SUPER_ADMIN', 'ADMIN', 'TEACHER'), endLiveSession);
router.put('/sessions/:roomId/end', protect, authorize('SUPER_ADMIN', 'ADMIN', 'TEACHER'), endLiveSession);

// 3. Course Lecture Live Class Controls
const connectLectureSchema = z
  .object({
    courseId: z.string().trim().min(1, 'courseId is required'),
    lectureId: z.string().trim().min(1, 'lectureId is required'),
    roomId: z.string().trim().optional(),
    title: z.string().trim().optional(),
    subject: z.string().trim().optional(),
    topic: z.string().trim().optional(),
    teacherName: z.string().trim().optional(),
    liveMode: z.enum(['livekit', 'stream_url']).optional(),
    streamUrl: z.string().trim().optional(),
    description: z.string().optional(),
    allowChat: z.boolean().optional(),
    allowDoubts: z.boolean().optional(),
    chatDelaySeconds: z.number().min(0).max(300).optional()
  })
  .passthrough();

const disconnectLectureSchema = z
  .object({
    courseId: z.string().trim().min(1, 'courseId is required'),
    lectureId: z.string().trim().min(1, 'lectureId is required'),
    roomId: z.string().trim().optional(),
    nextStatus: z.enum(['scheduled', 'ended']).optional(),
    recordingUrl: z.string().trim().optional()
  })
  .passthrough();

router.get('/course/:courseId/status', optionalProtect, getCourseLiveStatuses);
router.post(
  '/lecture/connect',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER'),
  validate({ body: connectLectureSchema }),
  connectLectureLive
);
const moderationSchema = z
  .object({
    roomId: z.string().trim().min(1, 'roomId is required'),
    allowChat: z.boolean().optional(),
    chatDelaySeconds: z.number().min(0).max(300).optional(),
    targetUserId: z.string().trim().optional(),
    ban: z.boolean().optional()
  })
  .passthrough();

router.post(
  '/lecture/disconnect',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER'),
  validate({ body: disconnectLectureSchema }),
  disconnectLectureLive
);
const publishRecordingSchema = z
  .object({
    courseId: z.string().trim().min(1, 'courseId is required'),
    lectureId: z.string().trim().min(1, 'lectureId is required'),
    roomId: z.string().trim().optional(),
    recordingUrl: z.string().trim().min(1, 'recordingUrl is required')
  })
  .passthrough();

router.post(
  '/lecture/moderation',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER'),
  validate({ body: moderationSchema }),
  updateLiveModeration
);
router.post(
  '/lecture/publish-recording',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER'),
  validate({ body: publishRecordingSchema }),
  publishLiveRecording
);

const notifyLectureSchema = z
  .object({
    courseId: z.string().trim().min(1, 'courseId is required'),
    lectureId: z.string().trim().min(1, 'lectureId is required'),
    title: z.string().trim().optional(),
    message: z.string().trim().optional(),
    startsInMinutes: z.number().min(0).max(180).optional()
  })
  .passthrough();

router.post(
  '/lecture/notify',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER'),
  validate({ body: notifyLectureSchema }),
  notifyLiveStartingSoon
);

export default router;

