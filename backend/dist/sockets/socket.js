import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { env } from '../config/env.js';
import { createRedisClient } from '../config/redis.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { LiveSession } from '../models/LiveSession.js';
import { User } from '../models/User.js';
import { Course } from '../models/Course.js';
let io = null;
const liveRoomsState = new Map();
const serializeLivePoll = (poll) => {
    if (!poll)
        return null;
    return {
        id: poll.id,
        roomId: poll.roomId,
        question: poll.question,
        options: poll.options.map((o) => ({ id: o.id, label: o.label, votes: o.votes })),
        totalVotes: poll.voters.size,
        status: poll.status,
        createdAt: poll.createdAt,
        closedAt: poll.closedAt
    };
};
const getOrCreateLiveRoomState = (roomId) => {
    let st = liveRoomsState.get(roomId);
    if (!st) {
        st = {
            allowChat: true,
            chatDelaySeconds: 0,
            bannedUsers: new Set(),
            lastSentAtByUser: new Map(),
            participants: new Map(),
            activePoll: null,
            hydrated: false
        };
        liveRoomsState.set(roomId, st);
    }
    return st;
};
const hydrateLiveRoomState = async (roomId) => {
    const st = getOrCreateLiveRoomState(roomId);
    if (st.hydrated)
        return st;
    try {
        const sess = await LiveSession.findOne({ roomId })
            .select('allowChat chatDelaySeconds bannedChatUserIds')
            .lean();
        if (sess) {
            st.allowChat = sess.allowChat !== false;
            st.chatDelaySeconds = Math.max(0, Math.min(300, Number(sess.chatDelaySeconds) || 0));
            st.bannedUsers = new Set(Array.isArray(sess.bannedChatUserIds) ? sess.bannedChatUserIds.map(String) : []);
        }
        st.hydrated = true;
    }
    catch {
        st.hydrated = true;
    }
    return st;
};
const serializeRoomParticipants = (roomId, st) => {
    const students = Array.from(st.participants.values())
        .filter((p) => p.role === 'student' && p.socketIds.size > 0)
        .sort((a, b) => a.joinedAt - b.joinedAt)
        .map((p) => ({
        userId: p.participantKey,
        name: p.name,
        joinedAt: p.joinedAt,
        isBanned: st.bannedUsers.has(p.participantKey)
    }));
    const count = io?.sockets.adapter.rooms.get(`live_room:${roomId}`)?.size || students.length;
    return {
        roomId,
        participants: students,
        viewerCount: students.length,
        count
    };
};
export const syncLiveRoomModeration = (roomId, updates) => {
    if (!roomId)
        return;
    const st = getOrCreateLiveRoomState(roomId);
    if (typeof updates.allowChat === 'boolean') {
        st.allowChat = updates.allowChat;
    }
    if (typeof updates.chatDelaySeconds === 'number' && Number.isFinite(updates.chatDelaySeconds)) {
        st.chatDelaySeconds = Math.max(0, Math.min(300, Math.round(updates.chatDelaySeconds)));
    }
    if (Array.isArray(updates.bannedChatUserIds)) {
        st.bannedUsers = new Set(updates.bannedChatUserIds.map(String));
    }
    st.hydrated = true;
    if (io) {
        io.to(`live_room:${roomId}`).emit('live_chat:settings_updated', {
            roomId,
            allowChat: st.allowChat,
            chatDelaySeconds: st.chatDelaySeconds,
            bannedUserIds: Array.from(st.bannedUsers)
        });
        io.to(`live_room:${roomId}`).emit('live_room:participants', serializeRoomParticipants(roomId, st));
    }
};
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
                const decoded = verifyAccessToken(rawToken);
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
        // Zero-timer per-socket sliding window rate limiter (max 30 events per 10 seconds)
        let eventCount = 0;
        let windowStart = Date.now();
        const isRateLimited = () => {
            const now = Date.now();
            if (now - windowStart >= 10000) {
                windowStart = now;
                eventCount = 0;
            }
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
                const decoded = verifyAccessToken(data.token);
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
        // Live Classroom Room Chat, Roster & Moderation
        socket.on('live_chat:join', async (payload) => {
            if (isRateLimited()) {
                socket.emit('error', { message: 'Rate limit exceeded' });
                return;
            }
            const rawRoomId = typeof payload === 'string' ? payload : payload?.roomId;
            const roomId = String(rawRoomId || '').trim();
            if (!roomId || roomId.length > 80 || !/^[a-zA-Z0-9_\-:]+$/.test(roomId)) {
                return;
            }
            // Guard against unbounded liveRoomsState memory growth via synthetic room floods
            if (!liveRoomsState.has(roomId) && liveRoomsState.size >= 500) {
                for (const [k, v] of liveRoomsState.entries()) {
                    if (v.participants.size === 0) {
                        liveRoomsState.delete(k);
                    }
                    if (liveRoomsState.size < 500)
                        break;
                }
                if (liveRoomsState.size >= 500) {
                    socket.emit('error', { message: 'Live room capacity reached' });
                    return;
                }
            }
            const authUser = socket.data?.user;
            const userRoleUpper = String(authUser?.role || '').toUpperCase();
            const isStaffToken = ADMIN_SOCKET_ROLES.has(userRoleUpper);
            // Enforce authentication & enrollment for paid live rooms
            if (!isStaffToken) {
                const sess = await LiveSession.findOne({ roomId })
                    .select('batchId courseId courseSlug')
                    .lean()
                    .catch(() => null);
                if (sess && sess.batchId && !['all', 'free-demo', 'public'].includes(sess.batchId)) {
                    let isFree = false;
                    if (sess.courseId || sess.courseSlug) {
                        const course = await Course.findOne(sess.courseSlug ? { slug: sess.courseSlug } : { _id: sess.courseId })
                            .select('price isFree')
                            .lean()
                            .catch(() => null);
                        if (course && (Number(course.price) === 0 || course.isFree === true)) {
                            isFree = true;
                        }
                    }
                    if (!isFree) {
                        if (!authUser?.id) {
                            socket.emit('unauthorized_room', { room: roomId, message: 'Authentication required for this live room.' });
                            return;
                        }
                        const dbUser = await User.findById(authUser.id).select('enrolledCourses isSuspended').lean().catch(() => null);
                        if (!dbUser || dbUser.isSuspended) {
                            socket.emit('unauthorized_room', { room: roomId, message: 'Account not authorized.' });
                            return;
                        }
                        const candidateIds = new Set([sess.batchId, sess.courseId, sess.courseSlug].filter(Boolean).map(String));
                        const isEnrolled = (dbUser.enrolledCourses || []).some((c) => {
                            const cId = typeof c === 'string' ? c : c?.courseId || c?.id || String(c);
                            return cId === 'all-access' || candidateIds.has(cId);
                        });
                        if (!isEnrolled) {
                            socket.emit('unauthorized_room', { room: roomId, message: 'Enrollment required to join this live room.' });
                            return;
                        }
                    }
                }
            }
            const roomKey = `live_room:${roomId}`;
            socket.join(roomKey);
            const st = await hydrateLiveRoomState(roomId);
            const requestedRole = typeof payload === 'object' ? String(payload?.role || '').toLowerCase() : '';
            const sessionRole = isStaffToken && requestedRole === 'teacher' ? 'teacher' : 'student';
            // Always prioritize cryptographically verified JWT userId over client-supplied payload.userId
            const participantKey = (authUser?.id ? String(authUser.id) : '') ||
                (typeof payload === 'object' && payload?.userId ? String(payload.userId).trim() : '') ||
                socket.id;
            const participantName = (typeof payload === 'object' && payload?.name ? String(payload.name).trim() : '') ||
                String(authUser?.name || (sessionRole === 'teacher' ? 'Instructor' : 'Student')).trim();
            const liveMetaMap = (socket.data.liveRoomMeta ||= {});
            liveMetaMap[roomId] = {
                participantKey,
                role: sessionRole,
                name: participantName.slice(0, 60)
            };
            const mapKey = `${sessionRole}:${participantKey}`;
            const existing = st.participants.get(mapKey);
            if (existing) {
                existing.socketIds.add(socket.id);
                existing.name = participantName.slice(0, 60);
            }
            else {
                st.participants.set(mapKey, {
                    participantKey,
                    userId: participantKey,
                    name: participantName.slice(0, 60),
                    role: sessionRole,
                    socketIds: new Set([socket.id]),
                    joinedAt: Date.now()
                });
            }
            // Send authoritative moderation state directly to joining client
            socket.emit('live_chat:state', {
                roomId,
                allowChat: st.allowChat,
                chatDelaySeconds: st.chatDelaySeconds,
                isBanned: sessionRole === 'student' && st.bannedUsers.has(participantKey),
                bannedUserIds: sessionRole === 'teacher' ? Array.from(st.bannedUsers) : undefined,
                activePoll: serializeLivePoll(st.activePoll),
                myVoteOptionId: st.activePoll?.voters.get(participantKey) || null
            });
            const rosterPayload = serializeRoomParticipants(roomId, st);
            io?.to(roomKey).emit('live_room:viewers', {
                roomId,
                count: rosterPayload.count,
                viewerCount: rosterPayload.viewerCount
            });
            io?.to(roomKey).emit('live_room:participants', rosterPayload);
        });
        const removeSocketFromLiveRoom = (roomId) => {
            const st = liveRoomsState.get(roomId);
            const roomKey = `live_room:${roomId}`;
            const liveMetaMap = socket.data?.liveRoomMeta;
            const meta = liveMetaMap?.[roomId];
            if (st && meta) {
                const mapKey = `${meta.role}:${meta.participantKey}`;
                const entry = st.participants.get(mapKey);
                if (entry) {
                    entry.socketIds.delete(socket.id);
                    if (entry.socketIds.size === 0) {
                        st.participants.delete(mapKey);
                    }
                }
                delete liveMetaMap[roomId];
            }
            if (st) {
                const rosterPayload = serializeRoomParticipants(roomId, st);
                io?.to(roomKey).emit('live_room:viewers', {
                    roomId,
                    count: rosterPayload.count,
                    viewerCount: rosterPayload.viewerCount
                });
                io?.to(roomKey).emit('live_room:participants', rosterPayload);
                // Evict empty rooms from RAM to prevent unbounded memory leak across ended classes
                if (st.participants.size === 0 && !st.activePoll) {
                    liveRoomsState.delete(roomId);
                }
            }
            else {
                const count = Math.max(0, (io?.sockets.adapter.rooms.get(roomKey)?.size || 1) - 1);
                io?.to(roomKey).emit('live_room:viewers', { roomId, count, viewerCount: count });
            }
        };
        socket.on('live_chat:leave', (roomId) => {
            if (!roomId || typeof roomId !== 'string')
                return;
            const roomKey = `live_room:${roomId}`;
            socket.leave(roomKey);
            removeSocketFromLiveRoom(roomId);
        });
        socket.on('live_chat:update_settings', async (payload) => {
            const authUser = socket.data?.user;
            const userRole = String(authUser?.role || '').toUpperCase();
            if (!ADMIN_SOCKET_ROLES.has(userRole)) {
                socket.emit('live_chat:error', { message: 'Only instructors can update chat settings.' });
                return;
            }
            const roomId = String(payload?.roomId || '').trim();
            if (!roomId || !/^[a-zA-Z0-9_\-:]+$/.test(roomId))
                return;
            const st = await hydrateLiveRoomState(roomId);
            const dbPatch = {};
            if (typeof payload.allowChat === 'boolean') {
                st.allowChat = payload.allowChat;
                dbPatch.allowChat = payload.allowChat;
            }
            if (typeof payload.chatDelaySeconds === 'number' && Number.isFinite(payload.chatDelaySeconds)) {
                const cleanDelay = Math.max(0, Math.min(300, Math.round(payload.chatDelaySeconds)));
                st.chatDelaySeconds = cleanDelay;
                dbPatch.chatDelaySeconds = cleanDelay;
            }
            if (Object.keys(dbPatch).length > 0) {
                LiveSession.findOneAndUpdate({ roomId }, dbPatch).catch(() => { });
            }
            io?.to(`live_room:${roomId}`).emit('live_chat:settings_updated', {
                roomId,
                allowChat: st.allowChat,
                chatDelaySeconds: st.chatDelaySeconds
            });
        });
        socket.on('live_chat:ban_user', async (payload) => {
            const authUser = socket.data?.user;
            const userRole = String(authUser?.role || '').toUpperCase();
            if (!ADMIN_SOCKET_ROLES.has(userRole)) {
                socket.emit('live_chat:error', { message: 'Only instructors can moderate students.' });
                return;
            }
            const roomId = String(payload?.roomId || '').trim();
            const targetUserId = String(payload?.targetUserId || '').trim();
            if (!roomId || !targetUserId)
                return;
            const st = await hydrateLiveRoomState(roomId);
            const shouldBan = payload.ban !== false;
            if (shouldBan) {
                st.bannedUsers.add(targetUserId);
            }
            else {
                st.bannedUsers.delete(targetUserId);
            }
            const bannedList = Array.from(st.bannedUsers);
            LiveSession.findOneAndUpdate({ roomId }, { bannedChatUserIds: bannedList }).catch(() => { });
            io?.to(`live_room:${roomId}`).emit('live_chat:ban_status', {
                roomId,
                targetUserId,
                isBanned: shouldBan
            });
            io?.to(`live_room:${roomId}`).emit('live_room:participants', serializeRoomParticipants(roomId, st));
        });
        socket.on('live_chat:send', async (payload) => {
            if (isRateLimited()) {
                socket.emit('live_chat:error', { message: 'Rate limit exceeded. Slow down slightly.' });
                return;
            }
            const roomId = String(payload?.roomId || '').trim();
            const message = String(payload?.message || '').trim().slice(0, 600);
            if (!roomId || !message || !/^[a-zA-Z0-9_\-:]+$/.test(roomId))
                return;
            const st = await hydrateLiveRoomState(roomId);
            const user = socket.data?.user;
            if (!user?.id) {
                socket.emit('live_chat:error', {
                    roomId,
                    code: 'AUTH_REQUIRED',
                    message: 'Please sign in to send messages in live chat.'
                });
                return;
            }
            const userRole = String(user?.role || '').toUpperCase();
            const liveMeta = socket.data?.liveRoomMeta?.[roomId];
            // Security: Never allow non-staff to claim teacher role; staff acting in student LMS tab uses 'student' rules
            const isActingTeacher = ADMIN_SOCKET_ROLES.has(userRole) &&
                payload?.role !== 'student' &&
                liveMeta?.role !== 'student';
            const senderKey = liveMeta?.participantKey ||
                String(payload?.userId || '').trim() ||
                (user?.id ? String(user.id) : '') ||
                socket.id;
            if (!isActingTeacher) {
                if (!st.allowChat) {
                    socket.emit('live_chat:error', {
                        roomId,
                        code: 'CHAT_DISABLED',
                        message: 'Live chat is disabled by the instructor.'
                    });
                    return;
                }
                if (st.bannedUsers.has(senderKey)) {
                    socket.emit('live_chat:error', {
                        roomId,
                        code: 'CHAT_BANNED',
                        message: 'You are restricted from sending messages in this live chat.'
                    });
                    return;
                }
                if (st.chatDelaySeconds > 0) {
                    const now = Date.now();
                    const lastSent = st.lastSentAtByUser.get(senderKey) || 0;
                    const elapsedMs = now - lastSent;
                    const waitMs = st.chatDelaySeconds * 1000 - elapsedMs;
                    if (waitMs > 0) {
                        const retryAfterSeconds = Math.ceil(waitMs / 1000);
                        socket.emit('live_chat:error', {
                            roomId,
                            code: 'CHAT_SLOW_MODE',
                            retryAfterSeconds,
                            message: `Slow mode active. Wait ${retryAfterSeconds}s before sending another message.`
                        });
                        return;
                    }
                    st.lastSentAtByUser.set(senderKey, now);
                }
            }
            const senderName = String((isActingTeacher ? payload?.senderName || user?.name : liveMeta?.name || user?.name || payload?.senderName) ||
                (isActingTeacher ? 'Instructor' : 'Student'))
                .trim()
                .slice(0, 60);
            io?.to(`live_room:${roomId}`).emit('live_chat:message', {
                id: `lmsg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                roomId,
                senderId: senderKey,
                senderName,
                role: isActingTeacher ? 'teacher' : 'student',
                message,
                timestamp: Date.now()
            });
        });
        socket.on('live_poll:create', async (payload) => {
            const authUser = socket.data?.user;
            const userRole = String(authUser?.role || '').toUpperCase();
            if (!ADMIN_SOCKET_ROLES.has(userRole)) {
                socket.emit('live_poll:error', { message: 'Only instructors can create polls.' });
                return;
            }
            const roomId = String(payload?.roomId || '').trim();
            const question = String(payload?.question || '').trim().slice(0, 240);
            const rawOptions = Array.isArray(payload?.options)
                ? payload.options.map((o) => String(o || '').trim().slice(0, 120)).filter(Boolean)
                : [];
            if (!roomId || !question || rawOptions.length < 2) {
                socket.emit('live_poll:error', { message: 'Provide a poll question and at least 2 options.' });
                return;
            }
            const st = await hydrateLiveRoomState(roomId);
            st.activePoll = {
                id: `lpoll_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                roomId,
                question,
                options: rawOptions.slice(0, 6).map((label, idx) => ({
                    id: `opt_${idx + 1}`,
                    label,
                    votes: 0
                })),
                status: 'open',
                createdAt: Date.now(),
                voters: new Map()
            };
            io?.to(`live_room:${roomId}`).emit('live_poll:updated', {
                roomId,
                poll: serializeLivePoll(st.activePoll)
            });
        });
        socket.on('live_poll:vote', async (payload) => {
            const roomId = String(payload?.roomId || '').trim();
            const pollId = String(payload?.pollId || '').trim();
            const optionId = String(payload?.optionId || '').trim();
            if (!roomId || !pollId || !optionId)
                return;
            const voterAuth = socket.data?.user;
            if (!voterAuth?.id) {
                socket.emit('live_poll:error', { roomId, message: 'Please sign in to vote in live polls.' });
                return;
            }
            const st = await hydrateLiveRoomState(roomId);
            const poll = st.activePoll;
            if (!poll || poll.id !== pollId) {
                socket.emit('live_poll:error', { roomId, message: 'Poll is no longer active.' });
                return;
            }
            if (poll.status !== 'open') {
                socket.emit('live_poll:error', { roomId, message: 'This poll has been closed.' });
                return;
            }
            const liveMeta = socket.data?.liveRoomMeta?.[roomId];
            const voterKey = liveMeta?.participantKey ||
                String(payload?.userId || '').trim() ||
                (socket.data?.user?.id ? String(socket.data.user.id) : '') ||
                socket.id;
            if (poll.voters.has(voterKey)) {
                socket.emit('live_poll:error', { roomId, message: 'You have already voted in this poll.' });
                return;
            }
            const targetOpt = poll.options.find((o) => o.id === optionId);
            if (!targetOpt)
                return;
            targetOpt.votes += 1;
            poll.voters.set(voterKey, optionId);
            socket.emit('live_poll:vote_ack', { roomId, pollId, optionId });
            io?.to(`live_room:${roomId}`).emit('live_poll:updated', {
                roomId,
                poll: serializeLivePoll(poll)
            });
        });
        socket.on('live_poll:close', async (payload) => {
            const authUser = socket.data?.user;
            const userRole = String(authUser?.role || '').toUpperCase();
            if (!ADMIN_SOCKET_ROLES.has(userRole)) {
                socket.emit('live_poll:error', { message: 'Only instructors can close polls.' });
                return;
            }
            const roomId = String(payload?.roomId || '').trim();
            if (!roomId)
                return;
            const st = await hydrateLiveRoomState(roomId);
            if (!st.activePoll)
                return;
            if (payload?.pollId && st.activePoll.id !== payload.pollId)
                return;
            st.activePoll.status = 'closed';
            st.activePoll.closedAt = Date.now();
            io?.to(`live_room:${roomId}`).emit('live_poll:updated', {
                roomId,
                poll: serializeLivePoll(st.activePoll)
            });
        });
        socket.on('live_poll:clear', async (payload) => {
            const authUser = socket.data?.user;
            const userRole = String(authUser?.role || '').toUpperCase();
            if (!ADMIN_SOCKET_ROLES.has(userRole))
                return;
            const roomId = String(payload?.roomId || '').trim();
            if (!roomId)
                return;
            const st = await hydrateLiveRoomState(roomId);
            st.activePoll = null;
            io?.to(`live_room:${roomId}`).emit('live_poll:updated', {
                roomId,
                poll: null
            });
        });
        socket.on('disconnecting', () => {
            for (const r of socket.rooms) {
                if (r.startsWith('live_room:')) {
                    const roomId = r.slice(10);
                    removeSocketFromLiveRoom(roomId);
                }
            }
        });
        socket.on('disconnect', () => {
            // No per-socket timer to clean up; sliding window is stateless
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
    id: item?.id || item?.slug || item?._id?.toString?.() || undefined,
    _id: item?._id?.toString?.() || undefined,
    slug: item?.slug,
    title: item?.title,
    subtitle: item?.subtitle,
    shortDescription: item?.shortDescription,
    description: item?.description,
    subject: item?.subject,
    subjects: item?.subjects,
    category: item?.category,
    goal: item?.goal,
    targetClass: item?.targetClass,
    targetYear: item?.targetYear,
    targetExam: item?.targetExam,
    academicSession: item?.academicSession,
    price: item?.price,
    originalPrice: item?.originalPrice,
    pricingConfig: item?.pricingConfig,
    tier: item?.tier,
    deliveryMode: item?.deliveryMode,
    mode: item?.mode,
    courseType: item?.courseType,
    deliveryFormats: item?.deliveryFormats,
    coverImage: item?.coverImage,
    badge: item?.badge,
    tags: item?.tags,
    features: item?.features,
    instructor: item?.instructor,
    leadFaculty: item?.leadFaculty,
    isPopular: item?.isPopular,
    isFeatured: item?.isFeatured,
    isPublished: item?.isPublished,
    rating: item?.rating,
    enrolmentCount: item?.enrolmentCount,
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
        else {
            const unpubId = course?.slug || course?.id || course?._id?.toString?.();
            if (unpubId) {
                io.emit('course:deleted', { id: unpubId });
                io.emit('cms_updated', { type: 'courses', action: 'unpublish', id: unpubId, timestamp: Date.now() });
            }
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
export const broadcastLiveLectureStatus = (payload) => {
    if (io) {
        const publicPayload = { ...payload, timestamp: Date.now() };
        delete publicPayload.streamUrl;
        delete publicPayload.recordingUrl;
        io.emit('live_lecture:status', publicPayload);
        io.to('admin_room').emit('live_lecture:status', {
            ...payload,
            timestamp: Date.now()
        });
        if (payload.roomId) {
            io.to(`live_room:${payload.roomId}`).emit('live_lecture:status', {
                ...payload,
                timestamp: Date.now()
            });
        }
    }
};
