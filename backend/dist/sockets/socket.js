import { Server as SocketIOServer } from 'socket.io';
import jwt from 'jsonwebtoken';
import { createAdapter } from '@socket.io/redis-adapter';
import { env } from '../config/env.js';
import { createRedisClient } from '../config/redis.js';
let io = null;
const allowedOrigins = env.ALLOWED_ORIGINS_ARRAY;
export const initSocket = (server) => {
    io = new SocketIOServer(server, {
        cors: {
            origin: (origin, callback) => {
                // Allow requests with no origin (like mobile apps, curl, or same-origin)
                if (!origin)
                    return callback(null, true);
                // Allow localhost and loopback IP origins ONLY outside production
                if (env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
                    return callback(null, true);
                }
                // Allow production domain dkacademyjee.com and its subdomains (HTTPS in production)
                if (env.NODE_ENV === 'production'
                    ? /^https:\/\/([a-zA-Z0-9-]+\.)*dkacademyjee\.com(:\d+)?$/.test(origin)
                    : /^https?:\/\/([a-zA-Z0-9-]+\.)*dkacademyjee\.com(:\d+)?$/.test(origin)) {
                    return callback(null, true);
                }
                // Check configured allowedOrigins from environment using strict exact match
                if (allowedOrigins.some((allowed) => allowed && allowed !== '*' && allowed === origin)) {
                    return callback(null, true);
                }
                // Reject unauthorized cross-origin WebSocket connections
                return callback(new Error(`Socket CORS Security Violation: Origin ${origin} not authorized.`));
            },
            methods: ['GET', 'POST', 'PUT', 'DELETE'],
            credentials: true
        },
        maxHttpBufferSize: 1e6, // 1MB payload ceiling
        pingTimeout: 20000,
        pingInterval: 25000
    });
    // Attach Redis adapter if REDIS_URL is provided (enables cross-worker event broadcasting)
    if (env.REDIS_URL && env.REDIS_URL.trim() !== '') {
        try {
            const pubClient = createRedisClient();
            const subClient = pubClient ? pubClient.duplicate() : null;
            if (pubClient && subClient) {
                pubClient.on('error', (err) => {
                    console.warn('[Socket.io Redis pubClient] Warning:', err.message);
                });
                subClient.on('error', (err) => {
                    console.warn('[Socket.io Redis subClient] Warning:', err.message);
                });
                Promise.all([pubClient.connect(), subClient.connect()])
                    .then(() => {
                    io.adapter(createAdapter(pubClient, subClient));
                    console.log('[Socket.io] Redis adapter attached for multi-worker scaling.');
                })
                    .catch((err) => {
                    console.warn('[Socket.io] Redis adapter failed to connect, continuing with in-memory adapter:', err.message);
                });
            }
        }
        catch (err) {
            console.warn('[Socket.io] Could not initialize Redis adapter:', err.message);
        }
    }
    // Optional handshake authentication middleware
    io.use((socket, next) => {
        try {
            const rawToken = socket.handshake.auth?.token ||
                socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');
            if (rawToken && typeof rawToken === 'string') {
                const decoded = jwt.verify(rawToken, env.JWT_SECRET, { algorithms: ['HS256'] });
                socket.data.user = decoded;
            }
        }
        catch {
            // Allow connection even if token expired or invalid, socket.data.user remains undefined
        }
        next();
    });
    const ADMIN_SOCKET_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'COUNSELOR', 'FACULTY', 'TEACHER', 'CMS_MANAGER', 'LEAD_MANAGER', 'DIRECTOR']);
    io.on('connection', (socket) => {
        // Auto-join user & admin rooms if handshake already carried a verified JWT
        if (socket.data?.user?.id) {
            socket.join(`user:${socket.data.user.id}`);
            const roleUpper = String(socket.data.user.role || '').toUpperCase();
            if (ADMIN_SOCKET_ROLES.has(roleUpper)) {
                socket.join('admin_room');
            }
        }
        // Simple per-socket message rate limiting (max 30 events per 10 seconds)
        let eventCount = 0;
        const rateLimitTimer = setInterval(() => {
            eventCount = 0;
        }, 10000);
        const isRateLimited = () => {
            eventCount++;
            return eventCount > 30;
        };
        // Client-side authentication event (rate-limited, leaves previous user/admin rooms on re-auth)
        socket.on('authenticate', (data) => {
            if (isRateLimited()) {
                socket.emit('error', { message: 'Rate limit exceeded' });
                return;
            }
            try {
                if (!data?.token || typeof data.token !== 'string')
                    return;
                const decoded = jwt.verify(data.token, env.JWT_SECRET, { algorithms: ['HS256'] });
                // Leave any prior user/admin rooms before switching identity
                for (const r of socket.rooms) {
                    if (r.startsWith('user:') || r === 'admin_room' || r === 'counselor_room' || r === 'staff_room') {
                        socket.leave(r);
                    }
                }
                socket.data.user = decoded;
                if (decoded?.id) {
                    socket.join(`user:${decoded.id}`);
                }
                // Auto-join admin room if role permits
                const roleUpper = String(decoded?.role || '').toUpperCase();
                if (ADMIN_SOCKET_ROLES.has(roleUpper)) {
                    socket.join('admin_room');
                }
                socket.emit('authenticated', { userId: decoded.id, role: decoded.role });
            }
            catch {
                socket.emit('auth_error', { message: 'Invalid token' });
            }
        });
        // Join room with authorization validation
        socket.on('join_room', (room) => {
            if (isRateLimited()) {
                socket.emit('error', { message: 'Rate limit exceeded' });
                return;
            }
            if (!room || typeof room !== 'string' || room.length > 64 || !/^[a-zA-Z0-9_\-:]+$/.test(room)) {
                return;
            }
            const restrictedAdminRooms = ['admin_room', 'counselor_room', 'staff_room'];
            if (restrictedAdminRooms.includes(room)) {
                const userRole = String(socket.data?.user?.role || '').toUpperCase();
                if (!userRole || !ADMIN_SOCKET_ROLES.has(userRole)) {
                    socket.emit('unauthorized_room', { room });
                    return;
                }
            }
            if (room.startsWith('user:')) {
                const targetId = room.slice(5);
                const authedId = String(socket.data?.user?.id || '');
                const userRole = String(socket.data?.user?.role || '').toUpperCase();
                if (!authedId || (authedId !== targetId && !ADMIN_SOCKET_ROLES.has(userRole))) {
                    socket.emit('unauthorized_room', { room });
                    return;
                }
            }
            socket.join(room);
        });
        socket.on('disconnect', () => {
            clearInterval(rateLimitTimer);
        });
    });
    return io;
};
export const getIO = () => {
    if (!io) {
        throw new Error('Socket.io has not been initialized yet!');
    }
    return io;
};
// Real-time broadcast helpers (PII-bearing events scoped strictly to admin_room / target user)
export const broadcastNewLead = (lead) => {
    if (io) {
        io.to('admin_room').emit('new_lead', lead);
    }
};
export const broadcastLeadUpdated = (lead) => {
    if (io) {
        io.to('admin_room').emit('lead_updated', lead);
    }
};
export const broadcastLeadDeleted = (leadId) => {
    if (io) {
        io.to('admin_room').emit('lead_deleted', { id: leadId });
    }
};
export const broadcastCMSUpdated = (type, id, data) => {
    if (io) {
        io.emit('cms_updated', { type, id, data, timestamp: Date.now() });
    }
};
const isPubliclyPublished = (item) => {
    if (!item || typeof item !== 'object')
        return false;
    if (item.isPublished === false)
        return false;
    const status = String(item.status || '').toLowerCase();
    if (status === 'draft' || status === 'scheduled' || status === 'archived' || status === 'unpublished') {
        return false;
    }
    return true;
};
const toPublicContentMeta = (item) => ({
    id: item?.id || item?._id?.toString?.() || undefined,
    _id: item?._id?.toString?.() || undefined,
    slug: item?.slug,
    title: item?.title,
    subject: item?.subject,
    examType: item?.examType,
    moduleType: item?.moduleType || item?.type,
    status: item?.status,
    updatedAt: item?.updatedAt || new Date().toISOString()
});
export const broadcastCourseCreated = (course) => {
    if (io) {
        io.to('admin_room').emit('course:created', course);
        if (isPubliclyPublished(course)) {
            const safeMeta = toPublicContentMeta(course);
            io.emit('course:created', safeMeta);
            io.emit('cms_updated', { type: 'courses', action: 'create', id: safeMeta.id, timestamp: Date.now() });
        }
    }
};
export const broadcastCourseUpdated = (course) => {
    if (io) {
        io.to('admin_room').emit('course:updated', course);
        if (isPubliclyPublished(course)) {
            const safeMeta = toPublicContentMeta(course);
            io.emit('course:updated', safeMeta);
            io.emit('cms_updated', { type: 'courses', action: 'update', id: safeMeta.id, timestamp: Date.now() });
        }
    }
};
export const broadcastCourseDeleted = (courseId) => {
    if (io) {
        io.emit('course:deleted', { id: courseId });
        io.emit('cms_updated', { type: 'courses', action: 'delete', id: courseId, timestamp: Date.now() });
    }
};
export const broadcastPaymentSuccess = (paymentData) => {
    if (io) {
        io.to('admin_room').emit('payment:success', paymentData);
        io.to('admin_room').emit('order:created', paymentData);
        io.emit('cms_updated', { type: 'enrollment', courseId: paymentData.courseId, timestamp: Date.now() });
    }
};
export const broadcastAnnouncement = (announcement) => {
    if (io) {
        io.emit('announcement_broadcast', announcement);
    }
};
export const broadcastStudentRegistered = (student) => {
    if (io) {
        io.to('admin_room').emit('student_registered', student);
    }
};
export const broadcastTestSeriesCreated = (testSeries) => {
    if (io) {
        // Full document only to admin_room; public sockets receive safe metadata ONLY if Published
        io.to('admin_room').emit('test_series:created', testSeries);
        if (isPubliclyPublished(testSeries)) {
            const safeMeta = toPublicContentMeta(testSeries);
            io.emit('test_series:created', safeMeta);
            io.emit('cms_updated', { type: 'test_series', action: 'create', id: safeMeta.id, timestamp: Date.now() });
        }
    }
};
export const broadcastTestSeriesUpdated = (testSeries) => {
    if (io) {
        io.to('admin_room').emit('test_series:updated', testSeries);
        if (isPubliclyPublished(testSeries)) {
            const safeMeta = toPublicContentMeta(testSeries);
            io.emit('test_series:updated', safeMeta);
            io.emit('cms_updated', { type: 'test_series', action: 'update', id: safeMeta.id, timestamp: Date.now() });
        }
    }
};
export const broadcastTestSeriesDeleted = (testSeriesId) => {
    if (io) {
        io.emit('test_series:deleted', { id: testSeriesId });
        io.emit('cms_updated', { type: 'test_series', action: 'delete', id: testSeriesId, timestamp: Date.now() });
    }
};
export const broadcastDppPyqCreated = (item) => {
    if (io) {
        io.to('admin_room').emit('dpp_pyq:created', item);
        if (!isPubliclyPublished(item))
            return;
        const rawType = (item.moduleType || item.type || 'DPP').toString().toUpperCase();
        const isBitsat = rawType === 'BITSAT' || (item.badgeCode && item.badgeCode.includes('BITSAT')) || (item.title && item.title.includes('BITSAT'));
        const isPyq = !isBitsat && (rawType === 'PYQ' || (item.badgeCode && item.badgeCode.includes('PYQ')) || (item.title && item.title.includes('PYQ')));
        let notifTitle = `New DPP Sheet: ${item.title || item.chapter || 'Practice Problem'}`;
        let notifRoute = '/dpp';
        if (isBitsat) {
            notifTitle = `New BITSAT Speed Drill: ${item.title || 'BITSAT Speed Test'}`;
            notifRoute = '/bitsat';
        }
        else if (isPyq) {
            notifTitle = `New PYQ Archive: ${item.title || 'Solved Past Year Archive'}`;
            notifRoute = '/pyq';
        }
        const safeMeta = toPublicContentMeta(item);
        io.emit('dpp_pyq:created', safeMeta);
        io.emit('cms_updated', { type: 'dpp_pyq', action: 'create', id: safeMeta.id, timestamp: Date.now() });
        io.emit('notification:new', {
            title: notifTitle,
            description: `${item.subject || 'All Subjects'} • ${item.questionsCount || item.questions?.length || 20} Questions`,
            route: notifRoute,
            meta: safeMeta,
            timestamp: Date.now()
        });
    }
};
export const broadcastDppPyqUpdated = (item) => {
    if (io) {
        io.to('admin_room').emit('dpp_pyq:updated', item);
        if (isPubliclyPublished(item)) {
            const safeMeta = toPublicContentMeta(item);
            io.emit('dpp_pyq:updated', safeMeta);
            io.emit('cms_updated', { type: 'dpp_pyq', action: 'update', id: safeMeta.id, timestamp: Date.now() });
        }
    }
};
export const broadcastDppPyqDeleted = (itemId) => {
    if (io) {
        io.emit('dpp_pyq:deleted', { id: itemId });
        io.emit('cms_updated', { type: 'dpp_pyq', action: 'delete', id: itemId, timestamp: Date.now() });
    }
};
export const broadcastFreeLectureCreated = (item) => {
    if (io) {
        io.to('admin_room').emit('free_lecture:created', item);
        if (isPubliclyPublished(item)) {
            const safeMeta = toPublicContentMeta(item);
            io.emit('free_lecture:created', safeMeta);
            io.emit('cms_updated', { type: 'free_lecture', action: 'create', id: safeMeta.id, timestamp: Date.now() });
        }
    }
};
export const broadcastFreeLectureUpdated = (item) => {
    if (io) {
        io.to('admin_room').emit('free_lecture:updated', item);
        if (isPubliclyPublished(item)) {
            const safeMeta = toPublicContentMeta(item);
            io.emit('free_lecture:updated', safeMeta);
            io.emit('cms_updated', { type: 'free_lecture', action: 'update', id: safeMeta.id, timestamp: Date.now() });
        }
    }
};
export const broadcastFreeLectureDeleted = (itemId, extra) => {
    if (io) {
        console.log(`[Socket.IO] Emitting free_lecture:deleted for: ${itemId}`);
        const payload = { id: itemId, ...extra };
        io.emit('free_lecture:deleted', payload);
        io.emit('cms_updated', { type: 'free_lecture', action: 'delete', ...payload, timestamp: Date.now() });
    }
};
export const broadcastDoubtAnswered = (doubt) => {
    if (io) {
        const payload = {
            doubtId: doubt._id || doubt.id,
            studentId: doubt.studentId,
            studentName: doubt.studentName,
            courseId: doubt.courseId,
            courseTitle: doubt.courseTitle,
            subject: doubt.subject,
            chapter: doubt.chapter,
            topic: doubt.topic,
            question: doubt.question,
            answer: doubt.answer,
            answeredBy: doubt.answer?.adminName || 'DK Sir (Director)',
            answerText: doubt.answer?.answerText || '',
            answeredAt: doubt.answer?.answeredAt || new Date(),
            timestamp: Date.now()
        };
        // Emit to admin room and targeted student room (never leak studentEmail/phone globally)
        io.to('admin_room').emit('doubt:answered', { ...payload, studentEmail: doubt.studentEmail });
        if (doubt.studentId) {
            io.to(`user:${String(doubt.studentId)}`).emit('doubt:answered', payload);
        }
        io.emit('cms_updated', { type: 'doubts', action: 'answer', timestamp: Date.now() });
    }
};
export const broadcastNewDoubt = (doubt) => {
    if (io) {
        io.to('admin_room').emit('doubt:new', doubt);
        io.to('admin_room').emit('notification:new', {
            title: `New Doubt Raised by ${doubt.studentName}`,
            description: `${doubt.subject}: "${doubt.question?.slice(0, 80)}..."`,
            type: 'doubt',
            timestamp: Date.now(),
            unread: true,
            meta: doubt
        });
        io.emit('cms_updated', { type: 'doubts', action: 'create', timestamp: Date.now() });
    }
};
export const broadcastReviewCreated = (review) => {
    if (io) {
        io.to('admin_room').emit('review:created', review);
        if (String(review?.status || '').toUpperCase() === 'APPROVED') {
            const safeReview = { ...(review?.toObject ? review.toObject() : review) };
            delete safeReview.studentEmail;
            io.emit('review:created', safeReview);
            io.emit('cms_updated', { type: 'reviews', action: 'create', id: safeReview._id || safeReview.id, timestamp: Date.now() });
        }
    }
};
export const broadcastReviewUpdated = (review) => {
    if (io) {
        io.to('admin_room').emit('review:updated', review);
        if (String(review?.status || '').toUpperCase() === 'APPROVED') {
            const safeReview = { ...(review?.toObject ? review.toObject() : review) };
            delete safeReview.studentEmail;
            io.emit('review:updated', safeReview);
            io.emit('cms_updated', { type: 'reviews', action: 'update', id: safeReview._id || safeReview.id, timestamp: Date.now() });
        }
    }
};
export const broadcastReviewDeleted = (reviewId) => {
    if (io) {
        console.log(`[Socket.IO] Emitting review:deleted: ${reviewId}`);
        io.emit('review:deleted', { id: reviewId });
        io.emit('cms_updated', { type: 'reviews', action: 'delete', id: reviewId, timestamp: Date.now() });
    }
};
