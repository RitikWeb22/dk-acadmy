import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { env } from '../config/env.js';
import { LiveSession } from '../models/LiveSession.js';
import { Course } from '../models/Course.js';
import { BatchAnnouncement } from '../models/BatchAnnouncement.js';
import { cacheDel } from '../config/redis.js';
import { broadcastCourseUpdated, broadcastLiveLectureStatus, broadcastAnnouncement, syncLiveRoomModeration, cleanupLiveRoomState } from '../sockets/socket.js';
import { logger } from '../config/logger.js';
const findCourseByIdentifier = async (identifier) => {
    const clean = String(identifier || '').trim();
    if (!clean)
        return null;
    const orClauses = [{ slug: clean }];
    if (/^[0-9a-fA-F]{24}$/.test(clean)) {
        orClauses.push({ _id: clean });
    }
    return Course.findOne({ $or: orClauses });
};
const findLectureInCourse = (course, lectureId) => {
    if (!course || !lectureId)
        return null;
    for (const sec of course.curriculumSections || []) {
        const found = (sec.lectures || []).find((l) => l.id === lectureId);
        if (found)
            return found;
    }
    for (const subj of course.curriculumSubjects || []) {
        for (const unit of subj.units || []) {
            for (const chap of unit.chapters || []) {
                const found = (chap.lectures || []).find((l) => l.id === lectureId);
                if (found)
                    return found;
            }
        }
    }
    return null;
};
const patchLectureInCourse = (course, lectureId, patch) => {
    let modified = false;
    if (Array.isArray(course.curriculumSections)) {
        course.curriculumSections.forEach((sec) => {
            (sec.lectures || []).forEach((lec) => {
                if (lec.id === lectureId) {
                    Object.assign(lec, patch);
                    modified = true;
                }
            });
        });
    }
    if (Array.isArray(course.curriculumSubjects)) {
        course.curriculumSubjects.forEach((subj) => {
            (subj.units || []).forEach((unit) => {
                (unit.chapters || []).forEach((chap) => {
                    (chap.lectures || []).forEach((lec) => {
                        if (lec.id === lectureId) {
                            Object.assign(lec, patch);
                            modified = true;
                        }
                    });
                });
            });
        });
    }
    if (modified) {
        course.markModified('curriculumSections');
        course.markModified('curriculumSubjects');
    }
    return modified;
};
/**
 * Generates role-based LiveKit access token
 * Endpoint: POST /api/live/token
 */
export const getLiveToken = async (req, res) => {
    try {
        const { roomId, userId, role, userName, batchId } = req.body;
        if (!roomId) {
            res.status(400).json({ success: false, message: 'Room ID is required' });
            return;
        }
        if (!role) {
            res.status(400).json({ success: false, message: 'Role (teacher or student) is required' });
            return;
        }
        const apiKey = env.LIVEKIT_API_KEY;
        const apiSecret = env.LIVEKIT_API_SECRET;
        const livekitUrl = env.LIVEKIT_URL || 'wss://dk-acadmey-jpdi7yks.livekit.cloud';
        if (!apiKey || !apiSecret) {
            res.status(500).json({
                success: false,
                message: 'LiveKit server credentials are not configured in environment variables'
            });
            return;
        }
        const authUser = req.user;
        const authRole = String(authUser?.role || '').toUpperCase();
        const isAuthFacultyOrAdmin = Boolean(authUser && ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'FACULTY', 'DIRECTOR'].includes(authRole));
        const normalizedRole = String(role).trim().toLowerCase();
        const requestedTeacher = normalizedRole === 'teacher' ||
            normalizedRole === 'admin' ||
            normalizedRole === 'super_admin';
        // Disallow granting teacher/publisher permissions unless requester is verified staff
        if (requestedTeacher && !isAuthFacultyOrAdmin) {
            res.status(403).json({
                success: false,
                message: 'Forbidden: Only verified faculty and administrators can obtain instructor tokens'
            });
            return;
        }
        const isTeacher = isAuthFacultyOrAdmin && requestedTeacher;
        // Effective identity & display name strictly derived from auth if logged in
        const effectiveUserId = authUser?._id?.toString() ||
            (isTeacher ? `teacher_${Date.now()}` : `student_${Math.random().toString(36).substring(2, 9)}`);
        const effectiveName = authUser?.name ||
            (isTeacher ? 'Dharmendra Kumar (DK Sir)' : `Student ${effectiveUserId.slice(-4)}`);
        // Derive targetBatch authoritatively from LiveSession in DB when room exists (prevents client-side batchId bypass)
        const sessionRecord = await LiveSession.findOne({ roomId }).lean().catch(() => null);
        // Verify batch enrollment for students (C-07: never trust client-supplied userId)
        if (!isTeacher) {
            if (!sessionRecord && !authUser) {
                res.status(401).json({
                    success: false,
                    message: 'Authentication required to enter this live classroom.'
                });
                return;
            }
            const targetBatch = sessionRecord?.batchId || batchId || 'all';
            let isFreeAccess = targetBatch === 'all' || targetBatch === 'free-demo' || targetBatch === 'public';
            let matchedCourse = null;
            if (sessionRecord?.courseId || sessionRecord?.courseSlug) {
                matchedCourse = await findCourseByIdentifier(sessionRecord.courseSlug || sessionRecord.courseId || '');
                if (matchedCourse) {
                    if (Number(matchedCourse.price) === 0 || matchedCourse.isFree === true) {
                        isFreeAccess = true;
                    }
                    else if (sessionRecord.lectureId) {
                        const lec = findLectureInCourse(matchedCourse, sessionRecord.lectureId);
                        if (lec && (lec.isFree || lec.isFreePreview || lec.isPreview) && lec.isLocked !== true) {
                            isFreeAccess = true;
                        }
                    }
                }
            }
            // If batch is specified and not public/demo/free, verify authenticated student enrollment
            if (!isFreeAccess) {
                if (!authUser) {
                    res.status(401).json({
                        success: false,
                        message: 'Authentication required to enter this live classroom.'
                    });
                    return;
                }
                const candidateCourseIds = new Set([
                    targetBatch,
                    sessionRecord?.courseId,
                    sessionRecord?.courseSlug,
                    matchedCourse ? String(matchedCourse._id) : undefined,
                    matchedCourse?.slug
                ]
                    .filter(Boolean)
                    .map(String));
                const enrolledList = authUser.enrolledCourses || [];
                const isEnrolled = enrolledList.some((c) => {
                    const cId = typeof c === 'string' ? c : c?.courseId || c?.id || String(c);
                    return candidateCourseIds.has(cId) || cId === 'all-access';
                });
                // If not enrolled in this specific paid batch
                if (!isEnrolled && !isAuthFacultyOrAdmin) {
                    res.status(403).json({
                        success: false,
                        message: `Access denied: Student is not enrolled in batch "${targetBatch}". Please complete course enrollment to enter this live classroom.`
                    });
                    return;
                }
            }
        }
        // Construct LiveKit Access Token with per-connection unique suffix
        // (prevents DUPLICATE_IDENTITY kicks when reconnecting, refreshing, or testing in multiple tabs)
        const livekitIdentity = isTeacher
            ? `teacher_${effectiveUserId}_${Math.random().toString(36).slice(2, 6)}`
            : `student_${effectiveUserId}_${Math.random().toString(36).slice(2, 6)}`;
        const at = new AccessToken(apiKey, apiSecret, {
            identity: livekitIdentity,
            name: effectiveName,
            ttl: '6h'
        });
        if (isTeacher) {
            // Teacher role grants: full publisher, data publisher, subscriber, and room administrator
            at.addGrant({
                room: roomId,
                roomJoin: true,
                canPublish: true,
                canPublishData: true,
                canSubscribe: true,
                roomAdmin: true
            });
        }
        else {
            // Student role grants: viewer only (publish disabled), subscriber enabled, data channel for doubts
            at.addGrant({
                room: roomId,
                roomJoin: true,
                canPublish: false,
                canPublishData: true,
                canSubscribe: true,
                roomAdmin: false
            });
        }
        const token = await at.toJwt();
        // Increment active session participant count only for student joins (not teacher refreshes)
        if (!isTeacher) {
            try {
                await LiveSession.findOneAndUpdate({ roomId, status: 'LIVE' }, { $inc: { participantCount: 1 } });
            }
            catch {
                // non-blocking
            }
        }
        res.status(200).json({
            success: true,
            token,
            wsUrl: livekitUrl,
            roomId,
            userId: effectiveUserId,
            userName: effectiveName,
            role: isTeacher ? 'teacher' : 'student',
            permissions: {
                canPublish: isTeacher,
                canSubscribe: true,
                canPublishData: true,
                roomAdmin: isTeacher
            }
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[LiveKit Token Error]');
        res.status(500).json({
            success: false,
            message: error?.message || 'Failed to generate LiveKit access token'
        });
    }
};
/**
 * Fetch active or scheduled live sessions
 * Endpoint: GET /api/live/sessions
 */
export const getLiveSessions = async (req, res) => {
    try {
        const { status, batchId } = req.query;
        const query = {};
        if (status) {
            query.status = String(status).toUpperCase();
        }
        else {
            // Default: show currently live or scheduled sessions
            query.status = { $in: ['LIVE', 'SCHEDULED'] };
        }
        if (batchId && batchId !== 'all') {
            query.$or = [{ batchId }, { batchId: 'all' }];
        }
        const authUser = req.user;
        if (!authUser) {
            res.status(401).json({ success: false, message: 'Authentication required to view live sessions' });
            return;
        }
        const authRole = String(authUser.role || '').toUpperCase();
        const isStaff = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'FACULTY', 'DIRECTOR'].includes(authRole);
        const sessions = await LiveSession.find(query).sort({ status: -1, startedAt: -1, createdAt: -1 }).lean();
        const enrolledSet = new Set((authUser.enrolledCourses || []).map((c) => typeof c === 'string' ? c : c?.courseId || c?.id || String(c)));
        const safeSessions = isStaff
            ? sessions
            : sessions.map((sess) => {
                const isFreeOrPublic = sess.batchId === 'all' || sess.batchId === 'free-demo' || sess.batchId === 'public';
                const isEnrolled = enrolledSet.has('all-access') ||
                    (sess.batchId && enrolledSet.has(String(sess.batchId))) ||
                    (sess.courseId && enrolledSet.has(String(sess.courseId))) ||
                    (sess.courseSlug && enrolledSet.has(String(sess.courseSlug)));
                const sanitized = { ...sess };
                delete sanitized.bannedChatUserIds;
                if (!isFreeOrPublic && !isEnrolled) {
                    delete sanitized.streamUrl;
                    delete sanitized.recordingUrl;
                    sanitized.isLocked = true;
                }
                return sanitized;
            });
        res.status(200).json({
            success: true,
            count: safeSessions.length,
            data: safeSessions
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Start or create a live session
 * Endpoint: POST /api/live/sessions
 */
export const startLiveSession = async (req, res) => {
    try {
        const { roomId: customRoomId, title, subject = 'Mathematics', topic, batchId = 'all', batchName = 'JEE Rankers Comprehensive Batch', teacherId, teacherName = 'Dharmendra Kumar (DK Sir)', description } = req.body;
        const generatedRoomId = customRoomId?.trim() || `dk-live-${Date.now().toString(36)}`;
        const sessionTitle = title?.trim() || `${subject}: ${topic || 'Advanced Problem Solving Workshop'}`;
        const authUser = req.user;
        const effectiveTeacherId = authUser?._id?.toString() || teacherId || 'teacher_dk_sir';
        const effectiveTeacherName = String(teacherName || '').trim() ||
            authUser?.name ||
            'Dharmendra Kumar (DK Sir)';
        // Update existing or create new live session
        const session = await LiveSession.findOneAndUpdate({ roomId: generatedRoomId }, {
            roomId: generatedRoomId,
            title: sessionTitle,
            subject,
            topic: topic || 'JEE Advanced Exam Tactics',
            batchId,
            batchName,
            teacherId: effectiveTeacherId,
            teacherName: effectiveTeacherName,
            status: 'LIVE',
            startedAt: new Date(),
            endedAt: null,
            participantCount: 1,
            description: description || 'Official DK Academy Live Lecture Stream'
        }, { upsert: true, new: true });
        // Also auto-generate teacher token for convenience when LiveKit is configured
        const apiKey = env.LIVEKIT_API_KEY;
        const apiSecret = env.LIVEKIT_API_SECRET;
        const livekitUrl = env.LIVEKIT_URL || 'wss://dk-acadmey-jpdi7yks.livekit.cloud';
        let teacherToken = null;
        if (apiKey && apiSecret) {
            const at = new AccessToken(apiKey, apiSecret, {
                identity: `teacher_${effectiveTeacherId}_${Math.random().toString(36).slice(2, 6)}`,
                name: effectiveTeacherName,
                ttl: '6h'
            });
            at.addGrant({
                room: generatedRoomId,
                roomJoin: true,
                canPublish: true,
                canPublishData: true,
                canSubscribe: true,
                roomAdmin: true
            });
            teacherToken = await at.toJwt();
        }
        res.status(201).json({
            success: true,
            message: 'Live session initialized successfully',
            data: session,
            token: teacherToken,
            wsUrl: livekitUrl
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * End a live session for everyone
 * Endpoint: POST /api/live/sessions/:roomId/end or PUT /api/live/sessions/:roomId/end
 */
export const endLiveSession = async (req, res) => {
    try {
        const roomId = String(req.params.roomId || '').trim();
        const session = await LiveSession.findOneAndUpdate({ roomId }, {
            status: 'ENDED',
            endedAt: new Date()
        }, { new: true });
        if (!session) {
            res.status(404).json({ success: false, message: 'Live session not found' });
            return;
        }
        // Try closing room via LiveKit RoomServiceClient
        const apiKey = env.LIVEKIT_API_KEY;
        const apiSecret = env.LIVEKIT_API_SECRET;
        const livekitUrl = env.LIVEKIT_URL;
        if (apiKey && apiSecret && livekitUrl) {
            try {
                const httpUrl = livekitUrl.replace('wss://', 'https://').replace('ws://', 'http://');
                const roomService = new RoomServiceClient(httpUrl, apiKey, apiSecret);
                await roomService.deleteRoom(roomId);
            }
            catch (err) {
                logger.warn({ err: err?.message || err }, '[LiveKit RoomService Delete Warning]');
            }
        }
        if (session.courseId && session.lectureId) {
            broadcastLiveLectureStatus({
                courseId: String(session.courseId),
                courseSlug: session.courseSlug || String(session.courseId),
                lectureId: String(session.lectureId),
                roomId,
                liveStatus: 'ended',
                endedAt: new Date().toISOString()
            });
        }
        await cleanupLiveRoomState(roomId);
        res.status(200).json({
            success: true,
            message: 'Live session closed successfully for all participants',
            data: session
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Get single session by roomId
 * Endpoint: GET /api/live/sessions/:roomId
 */
export const getLiveSessionById = async (req, res) => {
    try {
        const authUser = req.user;
        if (!authUser) {
            res.status(401).json({ success: false, message: 'Authentication required to view live session details' });
            return;
        }
        const roomId = String(req.params.roomId || '').trim();
        const session = await LiveSession.findOne({ roomId }).lean();
        if (!session) {
            res.status(404).json({ success: false, message: 'Session not found' });
            return;
        }
        const authRole = String(authUser.role || '').toUpperCase();
        const isStaff = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'FACULTY', 'DIRECTOR'].includes(authRole);
        if (!isStaff) {
            const isFreeOrPublic = session.batchId === 'all' || session.batchId === 'free-demo' || session.batchId === 'public';
            const enrolledSet = new Set((authUser.enrolledCourses || []).map((c) => typeof c === 'string' ? c : c?.courseId || c?.id || String(c)));
            const isEnrolled = enrolledSet.has('all-access') ||
                (session.batchId && enrolledSet.has(String(session.batchId))) ||
                (session.courseId && enrolledSet.has(String(session.courseId))) ||
                (session.courseSlug && enrolledSet.has(String(session.courseSlug)));
            if (!isFreeOrPublic && !isEnrolled) {
                res.status(403).json({
                    success: false,
                    message: 'Access denied: Enrollment required to access this live session.'
                });
                return;
            }
            const safeSession = { ...session };
            delete safeSession.bannedChatUserIds;
            res.status(200).json({ success: true, data: safeSession });
            return;
        }
        res.status(200).json({ success: true, data: session });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Connect and activate a specific course lecture as LIVE
 * Endpoint: POST /api/live/lecture/connect
 */
export const connectLectureLive = async (req, res) => {
    try {
        const { courseId, lectureId, roomId: customRoomId, title, subject, topic, teacherName, liveMode = 'livekit', streamUrl = '', description = '', allowChat = true, allowDoubts = true, chatDelaySeconds = 0 } = req.body;
        if (!courseId || !lectureId) {
            res.status(400).json({ success: false, message: 'courseId and lectureId are required' });
            return;
        }
        const course = await findCourseByIdentifier(courseId);
        if (!course) {
            res.status(404).json({ success: false, message: 'Course not found' });
            return;
        }
        const lecture = findLectureInCourse(course, lectureId);
        if (!lecture) {
            res.status(404).json({ success: false, message: 'Lecture not found inside course syllabus' });
            return;
        }
        const authUser = req.user;
        const effectiveTeacherId = authUser?._id?.toString() || authUser?.id || 'teacher_dk_sir';
        const effectiveTeacherName = String(teacherName || '').trim() ||
            authUser?.name ||
            course.leadFaculty?.name ||
            course.instructor ||
            'Dharmendra Kumar (DK Sir)';
        const cleanSlug = String(course.slug || course._id).replace(/[^a-zA-Z0-9_-]/g, '-');
        const cleanLecId = String(lectureId).replace(/[^a-zA-Z0-9_-]/g, '-');
        const roomId = String(customRoomId || '').trim() ||
            String(lecture.liveRoomId || '').trim() ||
            `live_${cleanSlug}_${cleanLecId}`.slice(0, 64);
        const modeNormalized = liveMode === 'stream_url' ? 'stream_url' : 'livekit';
        const cleanStreamUrl = String(streamUrl || '').trim();
        if (modeNormalized === 'stream_url' && !cleanStreamUrl) {
            res.status(400).json({
                success: false,
                message: 'Stream URL is required when Broadcast Mode is External Stream URL'
            });
            return;
        }
        const nowIso = new Date().toISOString();
        const effectiveTitle = String(title || '').trim() || lecture.title || 'Live Lecture';
        patchLectureInCourse(course, lectureId, {
            lessonType: 'live_class',
            isLiveClass: true,
            liveRoomId: roomId,
            liveStatus: 'live',
            liveMode: modeNormalized,
            liveStreamUrl: cleanStreamUrl,
            liveStartedAt: nowIso
        });
        await course.save();
        await cacheDel('courses:all', `course:${course.slug}`, `course:${course._id}`);
        const cleanDelaySeconds = Math.max(0, Math.min(300, Math.round(Number(chatDelaySeconds) || 0)));
        const session = await LiveSession.findOneAndUpdate({ roomId }, {
            roomId,
            title: effectiveTitle,
            subject: String(subject || '').trim() || course.category || 'Mathematics',
            topic: String(topic || '').trim() || effectiveTitle,
            batchId: course.slug || String(course._id),
            batchName: course.title,
            courseId: String(course._id),
            courseSlug: course.slug,
            lectureId: String(lectureId),
            liveMode: modeNormalized,
            streamUrl: cleanStreamUrl,
            allowChat: Boolean(allowChat),
            allowDoubts: Boolean(allowDoubts),
            chatDelaySeconds: cleanDelaySeconds,
            teacherId: effectiveTeacherId,
            teacherName: effectiveTeacherName,
            status: 'LIVE',
            startedAt: new Date(),
            endedAt: undefined,
            description: description || `Live lecture for ${course.title}`
        }, { upsert: true, new: true });
        await syncLiveRoomModeration(roomId, {
            allowChat: Boolean(allowChat),
            chatDelaySeconds: cleanDelaySeconds,
            bannedChatUserIds: Array.isArray(session?.bannedChatUserIds) ? session.bannedChatUserIds : []
        });
        let teacherToken = null;
        const apiKey = env.LIVEKIT_API_KEY;
        const apiSecret = env.LIVEKIT_API_SECRET;
        const livekitUrl = env.LIVEKIT_URL || 'wss://dk-acadmey-jpdi7yks.livekit.cloud';
        if (apiKey && apiSecret) {
            const at = new AccessToken(apiKey, apiSecret, {
                identity: `teacher_${effectiveTeacherId}_${Math.random().toString(36).slice(2, 6)}`,
                name: effectiveTeacherName,
                ttl: '6h'
            });
            at.addGrant({
                room: roomId,
                roomJoin: true,
                canPublish: true,
                canPublishData: true,
                canSubscribe: true,
                roomAdmin: true
            });
            teacherToken = await at.toJwt();
        }
        broadcastLiveLectureStatus({
            courseId: String(course._id),
            courseSlug: course.slug,
            lectureId: String(lectureId),
            roomId,
            liveStatus: 'live',
            liveMode: modeNormalized,
            streamUrl: cleanStreamUrl,
            title: effectiveTitle,
            teacherName: effectiveTeacherName,
            allowChat: Boolean(allowChat),
            chatDelaySeconds: cleanDelaySeconds,
            startedAt: nowIso
        });
        broadcastCourseUpdated(course);
        res.status(200).json({
            success: true,
            message: 'Live lecture connected and activated for students',
            data: {
                session,
                roomId,
                liveMode: modeNormalized,
                streamUrl: cleanStreamUrl,
                token: teacherToken,
                wsUrl: livekitUrl
            }
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[connectLectureLive Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Disconnect / End a live course lecture (disables live player on LMS)
 * Endpoint: POST /api/live/lecture/disconnect
 */
export const disconnectLectureLive = async (req, res) => {
    try {
        const { courseId, lectureId, roomId: customRoomId, nextStatus = 'ended', recordingUrl = '' } = req.body;
        if (!courseId || !lectureId) {
            res.status(400).json({ success: false, message: 'courseId and lectureId are required' });
            return;
        }
        const course = await findCourseByIdentifier(courseId);
        if (!course) {
            res.status(404).json({ success: false, message: 'Course not found' });
            return;
        }
        const lecture = findLectureInCourse(course, lectureId);
        const roomId = String(customRoomId || '').trim() ||
            String(lecture?.liveRoomId || '').trim() ||
            `live_${String(course.slug || course._id).replace(/[^a-zA-Z0-9_-]/g, '-')}_${String(lectureId).replace(/[^a-zA-Z0-9_-]/g, '-')}`.slice(0, 64);
        const normalizedNextStatus = nextStatus === 'scheduled' ? 'scheduled' : 'ended';
        const nowIso = new Date().toISOString();
        const cleanRecordingUrl = String(recordingUrl || '').trim();
        const patch = {
            liveStatus: normalizedNextStatus,
            liveEndedAt: nowIso
        };
        if (cleanRecordingUrl) {
            patch.videoUrl = cleanRecordingUrl;
            patch.lessonType = 'recorded_video';
            patch.isLiveClass = false;
        }
        patchLectureInCourse(course, lectureId, patch);
        await course.save();
        await cacheDel('courses:all', `course:${course.slug}`, `course:${course._id}`);
        const session = await LiveSession.findOneAndUpdate({ roomId }, { status: 'ENDED', endedAt: new Date() }, { new: true });
        const apiKey = env.LIVEKIT_API_KEY;
        const apiSecret = env.LIVEKIT_API_SECRET;
        const livekitUrl = env.LIVEKIT_URL;
        if (apiKey && apiSecret && livekitUrl) {
            try {
                const httpUrl = livekitUrl.replace('wss://', 'https://').replace('ws://', 'http://');
                const roomService = new RoomServiceClient(httpUrl, apiKey, apiSecret);
                await roomService.deleteRoom(roomId);
            }
            catch {
                // non-blocking if room already closed
            }
        }
        broadcastLiveLectureStatus({
            courseId: String(course._id),
            courseSlug: course.slug,
            lectureId: String(lectureId),
            roomId,
            liveStatus: normalizedNextStatus,
            endedAt: nowIso,
            recordingUrl: cleanRecordingUrl || undefined
        });
        broadcastCourseUpdated(course);
        await cleanupLiveRoomState(roomId);
        res.status(200).json({
            success: true,
            message: 'Live lecture disconnected',
            data: { session, roomId, liveStatus: normalizedNextStatus }
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[disconnectLectureLive Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Publish recorded live session video to the lecture (transitions lecture from Live to standard Recorded Lecture with full details)
 * Endpoint: POST /api/live/lecture/publish-recording
 */
export const publishLiveRecording = async (req, res) => {
    try {
        const { courseId, lectureId, roomId: customRoomId, recordingUrl } = req.body;
        const cleanRecordingUrl = String(recordingUrl || '').trim();
        if (!courseId || !lectureId || !cleanRecordingUrl) {
            res.status(400).json({
                success: false,
                message: 'courseId, lectureId, and recordingUrl are required'
            });
            return;
        }
        const course = await findCourseByIdentifier(courseId);
        if (!course) {
            res.status(404).json({ success: false, message: 'Course not found' });
            return;
        }
        const lecture = findLectureInCourse(course, lectureId);
        if (!lecture) {
            res.status(404).json({ success: false, message: 'Lecture not found inside course syllabus' });
            return;
        }
        const roomId = String(customRoomId || '').trim() ||
            String(lecture.liveRoomId || '').trim() ||
            `live_${String(course.slug || course._id).replace(/[^a-zA-Z0-9_-]/g, '-')}_${String(lectureId).replace(/[^a-zA-Z0-9_-]/g, '-')}`.slice(0, 64);
        const nowIso = new Date().toISOString();
        patchLectureInCourse(course, lectureId, {
            videoUrl: cleanRecordingUrl,
            lessonType: 'recorded_video',
            isLiveClass: false,
            liveStatus: 'ended',
            liveEndedAt: lecture.liveEndedAt || nowIso
        });
        await course.save();
        await cacheDel('courses:all', `course:${course.slug}`, `course:${course._id}`);
        await LiveSession.findOneAndUpdate({ roomId }, { status: 'ENDED', endedAt: new Date() }, { new: true });
        broadcastLiveLectureStatus({
            courseId: String(course._id),
            courseSlug: course.slug,
            lectureId: String(lectureId),
            roomId,
            liveStatus: 'ended',
            endedAt: nowIso,
            recordingUrl: cleanRecordingUrl
        });
        broadcastCourseUpdated(course);
        await cleanupLiveRoomState(roomId);
        res.status(200).json({
            success: true,
            message: 'Live class recording published to lecture',
            data: {
                courseId: String(course._id),
                lectureId: String(lectureId),
                roomId,
                recordingUrl: cleanRecordingUrl,
                liveStatus: 'ended'
            }
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[publishLiveRecording Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Get live status for all lectures in a course (used by Student LMS & Admin Studio)
 * Endpoint: GET /api/live/course/:courseId/status
 */
export const getCourseLiveStatuses = async (req, res) => {
    try {
        const courseId = String(req.params.courseId || '').trim();
        if (!courseId) {
            res.status(400).json({ success: false, message: 'courseId is required' });
            return;
        }
        const course = await findCourseByIdentifier(courseId);
        const candidateIds = [courseId];
        if (course) {
            candidateIds.push(String(course._id), course.slug);
        }
        const activeSessions = await LiveSession.find({
            $or: [
                { courseId: { $in: candidateIds } },
                { courseSlug: { $in: candidateIds } },
                { batchId: { $in: candidateIds } }
            ],
            status: 'LIVE'
        }).lean();
        const authUser = req.user;
        const authRole = String(authUser?.role || '').toUpperCase();
        const isStaff = Boolean(authUser && ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'FACULTY', 'DIRECTOR'].includes(authRole));
        const isFreeCourse = Boolean(course && (Number(course.price) === 0 || course.isFree === true));
        const enrolledSet = new Set((authUser?.enrolledCourses || []).map((c) => typeof c === 'string' ? c : c?.courseId || c?.id || String(c)));
        const isEnrolled = Boolean(authUser &&
            (isFreeCourse ||
                enrolledSet.has('all-access') ||
                candidateIds.some((cid) => enrolledSet.has(String(cid)))));
        const statusMap = {};
        const freeLectureIds = new Set();
        if (course) {
            const collectLectures = (lecs = []) => {
                lecs.forEach((lec) => {
                    if (lec && (lec.lessonType === 'live_class' || lec.isLiveClass)) {
                        const isFreeLec = Boolean((lec.isFree || lec.isFreePreview || lec.isPreview) && lec.isLocked !== true);
                        if (isFreeLec)
                            freeLectureIds.add(String(lec.id));
                        const canViewStream = isStaff || isEnrolled || isFreeLec;
                        statusMap[lec.id] = {
                            lectureId: lec.id,
                            roomId: lec.liveRoomId || '',
                            liveStatus: lec.liveStatus || 'scheduled',
                            liveMode: lec.liveMode || 'livekit',
                            streamUrl: canViewStream ? (lec.liveStreamUrl || '') : '',
                            liveScheduledAt: lec.liveScheduledAt || '',
                            startedAt: lec.liveStartedAt || '',
                            endedAt: lec.liveEndedAt || '',
                            recordingUrl: canViewStream && lec.lessonType === 'recorded_video' ? (lec.videoUrl || '') : ''
                        };
                    }
                });
            };
            (course.curriculumSections || []).forEach((s) => collectLectures(s.lectures));
            (course.curriculumSubjects || []).forEach((subj) => (subj.units || []).forEach((u) => (u.chapters || []).forEach((c) => collectLectures(c.lectures))));
        }
        const sanitizedActiveSessions = activeSessions.map((sess) => {
            const isFreeLec = Boolean(sess.lectureId && freeLectureIds.has(String(sess.lectureId)));
            const canViewStream = isStaff || isEnrolled || isFreeLec;
            if (sess.lectureId) {
                statusMap[sess.lectureId] = {
                    lectureId: sess.lectureId,
                    roomId: sess.roomId,
                    liveStatus: 'live',
                    liveMode: sess.liveMode || 'livekit',
                    streamUrl: canViewStream ? (sess.streamUrl || '') : '',
                    title: sess.title,
                    teacherName: sess.teacherName,
                    allowChat: sess.allowChat !== false,
                    chatDelaySeconds: Number(sess.chatDelaySeconds) || 0,
                    ...(isStaff ? { bannedChatUserIds: Array.isArray(sess.bannedChatUserIds) ? sess.bannedChatUserIds : [] } : {}),
                    startedAt: sess.startedAt,
                    participantCount: sess.participantCount || 0
                };
            }
            if (isStaff)
                return sess;
            const safeSess = { ...sess };
            delete safeSess.bannedChatUserIds;
            if (!canViewStream) {
                delete safeSess.streamUrl;
                delete safeSess.recordingUrl;
            }
            return safeSess;
        });
        res.status(200).json({
            success: true,
            data: {
                courseId: course ? String(course._id) : courseId,
                courseSlug: course?.slug || courseId,
                lectures: statusMap,
                activeSessions: sanitizedActiveSessions
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Update live classroom moderation controls (allowChat, slow-mode delay, ban/unban user)
 * Endpoint: POST /api/live/lecture/moderation
 */
export const updateLiveModeration = async (req, res) => {
    try {
        const { roomId, allowChat, chatDelaySeconds, targetUserId, ban } = req.body;
        const cleanRoomId = String(roomId || '').trim();
        if (!cleanRoomId) {
            res.status(400).json({ success: false, message: 'roomId is required' });
            return;
        }
        const session = await LiveSession.findOne({ roomId: cleanRoomId });
        const updatePatch = {};
        if (typeof allowChat === 'boolean') {
            updatePatch.allowChat = allowChat;
        }
        if (typeof chatDelaySeconds === 'number' && Number.isFinite(chatDelaySeconds)) {
            updatePatch.chatDelaySeconds = Math.max(0, Math.min(300, Math.round(chatDelaySeconds)));
        }
        let updatedBannedList;
        if (targetUserId && typeof ban === 'boolean') {
            const existingBanned = new Set(Array.isArray(session?.bannedChatUserIds) ? session.bannedChatUserIds.map(String) : []);
            if (ban) {
                existingBanned.add(String(targetUserId));
            }
            else {
                existingBanned.delete(String(targetUserId));
            }
            updatedBannedList = Array.from(existingBanned);
            updatePatch.bannedChatUserIds = updatedBannedList;
        }
        const savedSession = session
            ? await LiveSession.findOneAndUpdate({ roomId: cleanRoomId }, updatePatch, { new: true })
            : null;
        await syncLiveRoomModeration(cleanRoomId, {
            allowChat: typeof allowChat === 'boolean' ? allowChat : savedSession?.allowChat,
            chatDelaySeconds: typeof updatePatch.chatDelaySeconds === 'number'
                ? updatePatch.chatDelaySeconds
                : savedSession?.chatDelaySeconds,
            bannedChatUserIds: updatedBannedList
        });
        res.status(200).json({
            success: true,
            data: {
                roomId: cleanRoomId,
                allowChat: typeof allowChat === 'boolean' ? allowChat : savedSession?.allowChat !== false,
                chatDelaySeconds: typeof updatePatch.chatDelaySeconds === 'number'
                    ? updatePatch.chatDelaySeconds
                    : Number(savedSession?.chatDelaySeconds) || 0,
                bannedChatUserIds: updatedBannedList || savedSession?.bannedChatUserIds || []
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Notify enrolled batch students BEFORE going live (persists announcement + real-time chime/toast)
 * Endpoint: POST /api/live/lecture/notify
 */
export const notifyLiveStartingSoon = async (req, res) => {
    try {
        const { courseId, lectureId, title, message, startsInMinutes } = req.body;
        if (!courseId || !lectureId) {
            res.status(400).json({ success: false, message: 'courseId and lectureId are required' });
            return;
        }
        const course = await findCourseByIdentifier(courseId);
        if (!course) {
            res.status(404).json({ success: false, message: 'Course not found' });
            return;
        }
        const lecture = findLectureInCourse(course, String(lectureId));
        const lectureTitle = String(title || lecture?.title || 'Live Lecture').trim();
        const mins = typeof startsInMinutes === 'number' && Number.isFinite(startsInMinutes)
            ? Math.max(0, Math.min(180, Math.round(startsInMinutes)))
            : null;
        const timingText = mins === 0
            ? 'starting now!'
            : mins !== null
                ? `starting in ${mins} minute${mins === 1 ? '' : 's'}!`
                : 'starting soon!';
        const notifTitle = `Live Class Alert: ${lectureTitle}`.slice(0, 155);
        const notifMessage = String(message || '').trim().slice(0, 1000) ||
            `${lectureTitle} for ${course.title} is ${timingText} Open your Classroom to join live.`;
        const authUser = req.user;
        const createdBy = String(authUser?.name || course.leadFaculty?.name || 'DK Academy Instructor').trim();
        const targetCourseSlug = course.slug || String(course._id);
        const announcement = await BatchAnnouncement.create({
            courseId: targetCourseSlug,
            courseTitle: course.title,
            title: notifTitle,
            message: notifMessage,
            priority: 'urgent',
            createdBy
        });
        const liveLink = `/lms/course/${encodeURIComponent(targetCourseSlug)}`;
        broadcastAnnouncement({
            id: String(announcement._id),
            courseId: targetCourseSlug,
            courseTitle: course.title,
            title: notifTitle,
            message: notifMessage,
            priority: 'urgent',
            createdBy,
            link: liveLink,
            timestamp: announcement.createdAt?.toISOString() || new Date().toISOString()
        });
        res.status(200).json({
            success: true,
            message: 'Students notified about the upcoming live class.',
            data: announcement
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[notifyLiveStartingSoon Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
