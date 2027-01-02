import crypto from 'crypto';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { signAccessToken, verifyAccessToken, signRefreshToken, verifyRefreshToken } from '../utils/jwt.js';
import { User } from '../models/User.js';
import { PhoneOtp } from '../models/PhoneOtp.js';
import { Course } from '../models/Course.js';
import { Order } from '../models/Order.js';
import { broadcastStudentRegistered } from '../sockets/socket.js';
import { generateStudentId, generateTeacherId } from '../utils/uuid.js';
import { sendPasswordResetOtpEmail, sendSignupOtpEmail } from '../services/emailService.js';
import { cacheGet, cacheSet, cacheDel, cacheDelPattern, cacheCoalescedFetch } from '../config/redis.js';
import { sendFast2SmsOtp, sendFast2SmsManagedOtp, verifyFast2SmsManagedOtp, normalizeIndianPhone, maskIndianPhone } from '../services/smsService.js';
import { verifyFirebaseIdToken } from '../utils/firebaseVerify.js';
import { logger } from '../config/logger.js';
const MAX_USED_REFRESH_JTIS = 10000;
const MAX_REVOKED_TV_FLOORS = 10000;
const usedRefreshJtis = new Set();
const revokedTokenVersionFloors = new Map();
const getRevokedTokenVersionFloor = async (userId) => {
    const remote = await cacheGet(`auth:tv:floor:${userId}`).catch(() => null);
    const local = revokedTokenVersionFloors.get(userId) ?? 0;
    return Math.max(typeof remote === 'number' ? remote : 0, local);
};
const bumpRevokedTokenVersionFloor = async (userId, nextFloor) => {
    const current = await getRevokedTokenVersionFloor(userId);
    const floor = Math.max(current, nextFloor);
    if (revokedTokenVersionFloors.size >= MAX_REVOKED_TV_FLOORS) {
        const oldest = revokedTokenVersionFloors.keys().next().value;
        if (oldest)
            revokedTokenVersionFloors.delete(oldest);
    }
    revokedTokenVersionFloors.set(userId, floor);
    await cacheSet(`auth:tv:floor:${userId}`, floor, 7 * 24 * 60 * 60).catch(() => { });
};
const isRefreshJtiConsumed = async (jti) => {
    if (usedRefreshJtis.has(jti))
        return true;
    const cached = await cacheGet(`auth:refresh:used:${jti}`).catch(() => null);
    return cached !== null;
};
const consumeRefreshJti = async (jti) => {
    if (usedRefreshJtis.size >= MAX_USED_REFRESH_JTIS) {
        const oldest = usedRefreshJtis.values().next().value;
        if (oldest)
            usedRefreshJtis.delete(oldest);
    }
    usedRefreshJtis.add(jti);
    await cacheSet(`auth:refresh:used:${jti}`, '1', 7 * 24 * 60 * 60).catch(() => { });
};
const generateToken = (id, role, tokenVersion = 0) => {
    return signAccessToken(id, role, tokenVersion);
};
const getAuthCookieOptions = (maxAgeMs = 24 * 60 * 60 * 1000) => {
    const isProd = env.NODE_ENV === 'production';
    return {
        httpOnly: true,
        secure: isProd,
        sameSite: 'lax',
        path: '/',
        maxAge: maxAgeMs
    };
};
const setSessionCookie = (res, token, isAdmin = false) => {
    res.cookie(isAdmin ? 'adminToken' : 'token', token, getAuthCookieOptions(24 * 60 * 60 * 1000));
    try {
        const decoded = verifyAccessToken(token);
        const { token: refreshToken } = signRefreshToken(decoded.id, decoded.role, decoded.tv ?? 0);
        res.cookie('refreshToken', refreshToken, getAuthCookieOptions(7 * 24 * 60 * 60 * 1000));
    }
    catch {
        // Non-fatal: access cookie already set
    }
};
export const register = async (req, res) => {
    try {
        const { name, email, password, phone, targetExam, targetClass, targetYear } = req.body;
        const rawPhone = phone ? phone.toString().replace(/\D/g, '').slice(-10) : '';
        const cleanEmail = email && typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : undefined;
        if (!rawPhone && !cleanEmail) {
            res.status(400).json({ success: false, message: 'Please provide either a valid 10-digit phone number or email address.' });
            return;
        }
        // Check if user already exists with this phone number
        if (rawPhone) {
            const phoneExists = await User.findOne({ phone: rawPhone });
            if (phoneExists) {
                res.status(400).json({ success: false, message: 'An account is already registered with this phone number.' });
                return;
            }
        }
        // Check if user already exists with this email address
        if (cleanEmail) {
            const userExists = await User.findOne({ email: cleanEmail });
            if (userExists) {
                res.status(400).json({ success: false, message: 'An account already exists with this email address.' });
                return;
            }
        }
        if (!password || typeof password !== 'string' || password.trim().length < 6) {
            res.status(400).json({ success: false, message: 'Password must be at least 6 characters long.' });
            return;
        }
        const studentId = generateStudentId();
        const userPayload = {
            name: name?.trim(),
            password: password.trim(),
            phone: rawPhone || undefined,
            role: 'STUDENT',
            studentId,
            targetExam: targetExam || 'JEE Main & Advanced',
            targetClass: targetClass || 'Class 11th',
            targetYear: targetYear || '2028'
        };
        // If student provided an email, store it; if not, do NOT create dummy email
        if (cleanEmail) {
            userPayload.email = cleanEmail;
        }
        const user = await User.create(userPayload);
        const token = generateToken(user._id.toString(), user.role, user.tokenVersion || 0);
        setSessionCookie(res, token, false);
        // Real-time broadcast to Admin, Teachers, and active consoles via WebSockets
        try {
            broadcastStudentRegistered({
                _id: user._id.toString(),
                studentId: user.studentId,
                teacherId: user.teacherId,
                name: user.name,
                email: user.email,
                phone: user.phone,
                role: user.role,
                targetExam: user.targetExam,
                targetClass: user.targetClass,
                targetYear: user.targetYear,
                createdAt: user.createdAt
            });
            logger.info({ studentId: user.studentId }, '[Socket.io Broadcast] New student registered');
        }
        catch (socketErr) {
            logger.warn({ err: socketErr?.message || socketErr }, '[Socket Broadcast Warning]');
        }
        res.status(201).json({
            success: true,
            message: 'Account registered successfully',
            data: {
                _id: user._id,
                studentId: user.studentId,
                teacherId: user.teacherId,
                name: user.name,
                email: user.email,
                phone: user.phone,
                role: user.role,
                targetExam: user.targetExam,
                targetClass: user.targetClass,
                targetYear: user.targetYear,
                enrolledCourses: user.enrolledCourses || [],
                token
            }
        });
    }
    catch (error) {
        if (error?.code === 11000) {
            const key = Object.keys(error.keyPattern || error.keyValue || {})[0] || '';
            const fieldMsg = key === 'phone'
                ? 'An account is already registered with this phone number.'
                : key === 'email'
                    ? 'An account already exists with this email address.'
                    : 'An account with these details already exists.';
            res.status(400).json({ success: false, message: fieldMsg });
            return;
        }
        res.status(500).json({ success: false, message: error.message });
    }
};
export const googleAuth = async (req, res) => {
    try {
        const { credential, accessToken } = req.body;
        if (!credential && !accessToken) {
            res.status(400).json({ success: false, message: 'Google authentication credential is required.' });
            return;
        }
        let googleUser = null;
        const expectedGoogleClientId = process.env.GOOGLE_CLIENT_ID?.trim() ||
            process.env.VITE_GOOGLE_CLIENT_ID?.trim() ||
            process.env.CLIENT_ID?.trim();
        if (!expectedGoogleClientId && env.NODE_ENV === 'production') {
            res.status(503).json({ success: false, message: 'Google Sign-In is not configured on the server.' });
            return;
        }
        if (credential) {
            // 1. Verify Google ID token via official Google TokenInfo endpoint
            const googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`, {
                signal: AbortSignal.timeout(8000)
            });
            if (!googleRes.ok) {
                const errorData = await googleRes.json().catch(() => ({}));
                res.status(401).json({ success: false, message: errorData.error_description || 'Invalid Google credential token.' });
                return;
            }
            googleUser = (await googleRes.json());
            if (expectedGoogleClientId && googleUser?.aud !== expectedGoogleClientId) {
                res.status(401).json({ success: false, message: 'Google token audience mismatch.' });
                return;
            }
        }
        else if (accessToken) {
            // 2. Verify Access Token audience via Google TokenInfo before calling UserInfo
            const tokenInfoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`, { signal: AbortSignal.timeout(8000) });
            if (!tokenInfoRes.ok) {
                res.status(401).json({ success: false, message: 'Invalid Google access token.' });
                return;
            }
            const tokenInfo = (await tokenInfoRes.json());
            if (expectedGoogleClientId &&
                tokenInfo?.aud !== expectedGoogleClientId &&
                tokenInfo?.azp !== expectedGoogleClientId) {
                res.status(401).json({ success: false, message: 'Google access token audience mismatch.' });
                return;
            }
            const googleRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
                headers: { Authorization: `Bearer ${accessToken}` },
                signal: AbortSignal.timeout(8000)
            });
            if (!googleRes.ok) {
                res.status(401).json({ success: false, message: 'Invalid Google access token.' });
                return;
            }
            googleUser = (await googleRes.json());
        }
        if (!googleUser || !googleUser.email) {
            res.status(400).json({ success: false, message: 'Could not retrieve verified email from Google.' });
            return;
        }
        if (googleUser.email_verified === false || googleUser.email_verified === 'false') {
            res.status(403).json({ success: false, message: 'Google account email is not verified.' });
            return;
        }
        const cleanEmail = googleUser.email.trim().toLowerCase();
        let user = await User.findOne({ email: cleanEmail }).select('+googleId +tokenVersion');
        if (user) {
            if (user.isSuspended) {
                res.status(403).json({ success: false, message: 'Your account has been suspended. Please contact support.' });
                return;
            }
            // Security: Never allow silent Google OAuth takeover of privileged staff accounts
            if (user.role !== 'STUDENT' && (!user.googleId || user.googleId !== googleUser.sub)) {
                res.status(403).json({
                    success: false,
                    message: 'Administrative accounts must sign in through the admin portal with email and password.'
                });
                return;
            }
            // Existing user: Link googleId and avatar if not present
            let needsSave = false;
            if (!user.googleId && googleUser.sub) {
                user.googleId = googleUser.sub;
                needsSave = true;
            }
            if (!user.avatarUrl && googleUser.picture) {
                user.avatarUrl = googleUser.picture;
                needsSave = true;
            }
            if (needsSave) {
                await user.save();
            }
        }
        else {
            // New student registration via Google
            const studentId = generateStudentId();
            user = await User.create({
                name: (googleUser.name || cleanEmail.split('@')[0]).trim(),
                email: cleanEmail,
                googleId: googleUser.sub,
                avatarUrl: googleUser.picture,
                authProvider: 'google',
                role: 'STUDENT',
                studentId,
                targetExam: 'JEE Main & Advanced 2027',
                targetClass: 'Class 11th',
                targetYear: '2028'
            });
            try {
                broadcastStudentRegistered({
                    _id: user._id.toString(),
                    studentId: user.studentId,
                    name: user.name,
                    email: user.email,
                    phone: user.phone,
                    role: user.role,
                    targetExam: user.targetExam,
                    targetClass: user.targetClass,
                    targetYear: user.targetYear,
                    createdAt: user.createdAt
                });
                logger.info({ studentId: user.studentId }, '[Google Auth] New student registered with Google');
            }
            catch (socketErr) {
                logger.warn({ err: socketErr?.message || socketErr }, '[Socket Broadcast Warning]');
            }
        }
        const token = generateToken(user._id.toString(), user.role, user.tokenVersion || 0);
        setSessionCookie(res, token, false);
        res.status(200).json({
            success: true,
            message: 'Google authentication successful',
            data: {
                _id: user._id,
                studentId: user.studentId,
                teacherId: user.teacherId,
                name: user.name,
                email: user.email,
                phone: user.phone || '',
                avatarUrl: user.avatarUrl,
                role: user.role,
                targetExam: user.targetExam,
                targetClass: user.targetClass,
                targetYear: user.targetYear,
                enrolledCourses: user.enrolledCourses || [],
                token
            }
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[Google Auth Error]');
        res.status(500).json({ success: false, message: error.message || 'Server error during Google authentication.' });
    }
};
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_TIME_MS = 15 * 60 * 1000; // 15 minutes
export const login = async (req, res) => {
    try {
        const { email, phone, identifier, password } = req.body;
        const rawLookup = (identifier || phone || email || '').toString().trim();
        const genericErrorMessage = 'Invalid mobile number/email or password';
        if (!rawLookup || !password) {
            res.status(400).json({ success: false, message: genericErrorMessage });
            return;
        }
        const isPhoneInput = /^\+?[\d\s\-()]{10,16}$/.test(rawLookup);
        const cleanDigits = isPhoneInput ? rawLookup.replace(/\D/g, '').slice(-10) : '';
        const cleanEmail = rawLookup.toLowerCase();
        // Query by either email address, mobile number, or student ID
        const queryConditions = [];
        if (cleanEmail.includes('@')) {
            queryConditions.push({ email: cleanEmail });
        }
        if (cleanDigits && cleanDigits.length === 10) {
            queryConditions.push({ phone: cleanDigits });
            queryConditions.push({ email: `${cleanDigits}@student.dkacademy.in` });
        }
        if (rawLookup) {
            queryConditions.push({ studentId: rawLookup });
            queryConditions.push({ studentId: rawLookup.toUpperCase() });
        }
        if (queryConditions.length === 0) {
            res.status(401).json({ success: false, message: genericErrorMessage });
            return;
        }
        const user = await User.findOne({ $or: queryConditions }).select('+password +failedLoginAttempts +lockUntil +tokenVersion');
        if (!user) {
            res.status(401).json({ success: false, message: genericErrorMessage });
            return;
        }
        if (user.isSuspended) {
            res.status(403).json({ success: false, message: 'Your account has been suspended. Please contact support.' });
            return;
        }
        // Check account lockout
        if (user.lockUntil && user.lockUntil.getTime() > Date.now()) {
            res.status(401).json({ success: false, message: genericErrorMessage });
            return;
        }
        if (!user.password) {
            res.status(401).json({
                success: false,
                message: 'This account uses Google Sign-In. Please continue with Google or reset your password.'
            });
            return;
        }
        const isMatch = await user.comparePassword(password);
        if (!isMatch) {
            const updatedUser = await User.findByIdAndUpdate(user._id, { $inc: { failedLoginAttempts: 1 } }, { returnDocument: 'after', select: '+failedLoginAttempts' });
            if ((updatedUser?.failedLoginAttempts || 0) >= MAX_FAILED_ATTEMPTS) {
                await User.findByIdAndUpdate(user._id, { $set: { lockUntil: new Date(Date.now() + LOCK_TIME_MS) } });
            }
            res.status(401).json({ success: false, message: genericErrorMessage });
            return;
        }
        // Reset lockout counters on success
        if (user.failedLoginAttempts || user.lockUntil) {
            await User.findByIdAndUpdate(user._id, {
                $set: { failedLoginAttempts: 0 },
                $unset: { lockUntil: 1 }
            });
        }
        const token = generateToken(user._id.toString(), user.role, user.tokenVersion || 0);
        setSessionCookie(res, token, false);
        res.status(200).json({
            success: true,
            message: 'Login successful',
            data: {
                _id: user._id,
                studentId: user.studentId,
                teacherId: user.teacherId,
                name: user.name,
                email: user.email,
                phone: user.phone,
                role: user.role,
                targetExam: user.targetExam,
                targetClass: user.targetClass,
                targetYear: user.targetYear,
                avatarUrl: user.avatarUrl,
                dob: user.dob,
                preferredLanguage: user.preferredLanguage,
                city: user.city,
                state: user.state,
                parentName: user.parentName,
                parentPhone: user.parentPhone,
                schoolName: user.schoolName,
                board: user.board,
                enrolledCourses: user.enrolledCourses || [],
                token
            }
        });
    }
    catch (error) {
        if (error?.code === 11000) {
            const key = Object.keys(error.keyPattern || error.keyValue || {})[0] || '';
            const fieldMsg = key === 'phone'
                ? 'An account is already registered with this phone number.'
                : key === 'email'
                    ? 'An account already exists with this email address.'
                    : 'An account with these details already exists.';
            res.status(400).json({ success: false, message: fieldMsg });
            return;
        }
        res.status(500).json({ success: false, message: error.message });
    }
};
export const adminLogin = async (req, res) => {
    try {
        const { email, password } = req.body;
        const genericErrorMessage = 'Invalid email or password';
        if (!email || !password) {
            res.status(400).json({ success: false, message: genericErrorMessage });
            return;
        }
        const rawIdentifier = String(email || '').trim();
        const cleanEmail = rawIdentifier.toLowerCase();
        const upperId = rawIdentifier.toUpperCase();
        const user = await User.findOne({
            $or: [{ email: cleanEmail }, { teacherId: upperId }, { teacherId: rawIdentifier }]
        }).select('+password +failedLoginAttempts +lockUntil +tokenVersion');
        if (!user) {
            res.status(401).json({ success: false, message: genericErrorMessage });
            return;
        }
        // Role check: only administrative or faculty accounts can access admin portal
        const allowedAdminRoles = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'LEAD_MANAGER', 'COUNSELOR'];
        if (!allowedAdminRoles.includes(user.role)) {
            res.status(401).json({ success: false, message: genericErrorMessage });
            return;
        }
        if (user.isSuspended) {
            res.status(403).json({
                success: false,
                message: 'Your administrative account has been suspended. Please contact a Super Administrator.'
            });
            return;
        }
        // Check account lockout (generic response prevents admin email enumeration)
        if (user.lockUntil && user.lockUntil.getTime() > Date.now()) {
            res.status(401).json({
                success: false,
                message: genericErrorMessage
            });
            return;
        }
        if (!user.password) {
            res.status(401).json({
                success: false,
                message: genericErrorMessage
            });
            return;
        }
        const isMatch = await user.comparePassword(password);
        if (!isMatch) {
            const updatedUser = await User.findByIdAndUpdate(user._id, { $inc: { failedLoginAttempts: 1 } }, { returnDocument: 'after', select: '+failedLoginAttempts' });
            if ((updatedUser?.failedLoginAttempts || 0) >= MAX_FAILED_ATTEMPTS) {
                await User.findByIdAndUpdate(user._id, { $set: { lockUntil: new Date(Date.now() + LOCK_TIME_MS) } });
            }
            res.status(401).json({ success: false, message: genericErrorMessage });
            return;
        }
        // Reset lockout counters on success
        if (user.failedLoginAttempts || user.lockUntil) {
            await User.findByIdAndUpdate(user._id, {
                $set: { failedLoginAttempts: 0 },
                $unset: { lockUntil: 1 }
            });
        }
        const token = generateToken(user._id.toString(), user.role, user.tokenVersion || 0);
        setSessionCookie(res, token, true);
        res.status(200).json({
            success: true,
            message: `Welcome back, ${user.name}`,
            data: {
                token,
                user: {
                    id: user._id.toString(),
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    phone: user.phone,
                    avatarUrl: user.avatarUrl,
                    designation: user.designation,
                    department: user.department
                }
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const logout = async (req, res) => {
    try {
        const rawScope = typeof req.body?.scope === 'string' ? req.body.scope.trim().toLowerCase() : '';
        const adminHeader = String(req.headers['x-admin-request'] || '').toLowerCase();
        const isAdminScope = rawScope === 'admin' || (!rawScope && adminHeader === 'true');
        const isStudentScope = rawScope === 'student' || (!rawScope && adminHeader === 'false');
        // Cryptographically revoke active JWTs ONLY for the matching account scope so student logout never revokes an admin session
        if (req.user?._id && mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(req.user._id.toString())) {
            const userRole = String(req.user.role || '').toUpperCase();
            const shouldRevoke = (!isAdminScope && !isStudentScope) ||
                (isAdminScope && userRole !== 'STUDENT') ||
                (isStudentScope && userRole === 'STUDENT');
            if (shouldRevoke) {
                await User.findByIdAndUpdate(req.user._id, { $inc: { tokenVersion: 1 } }).catch(() => { });
            }
        }
        const isProd = env.NODE_ENV === 'production';
        const cookieOptions = {
            httpOnly: true,
            secure: isProd,
            sameSite: 'lax',
            path: '/'
        };
        if (isAdminScope) {
            res.clearCookie('adminToken', cookieOptions);
        }
        else if (isStudentScope) {
            res.clearCookie('token', cookieOptions);
        }
        else {
            res.clearCookie('token', cookieOptions);
            res.clearCookie('adminToken', cookieOptions);
        }
        res.clearCookie('refreshToken', cookieOptions);
        res.status(200).json({
            success: true,
            message: 'Logged out successfully'
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const refreshSession = async (req, res) => {
    try {
        const rawRefreshToken = (typeof req.cookies?.refreshToken === 'string' && req.cookies.refreshToken.trim()) ||
            (typeof req.body?.refreshToken === 'string' && req.body.refreshToken.trim()) ||
            undefined;
        let activeUser = req.user;
        if (rawRefreshToken) {
            let decodedRefresh;
            try {
                decodedRefresh = verifyRefreshToken(rawRefreshToken);
            }
            catch {
                res.status(401).json({ success: false, message: 'Invalid or expired refresh token.' });
                return;
            }
            if (await isRefreshJtiConsumed(decodedRefresh.jti)) {
                // Refresh token replay detected: revoke all active sessions for this user
                if (mongoose.connection.readyState === 1) {
                    await User.updateOne({ _id: decodedRefresh.id }, { $inc: { tokenVersion: 1 } }).catch(() => { });
                }
                await bumpRevokedTokenVersionFloor(decodedRefresh.id, (decodedRefresh.tv ?? 0) + 1);
                const clearOpts = {
                    httpOnly: true,
                    secure: env.NODE_ENV === 'production',
                    sameSite: 'lax',
                    path: '/'
                };
                res.clearCookie('token', clearOpts);
                res.clearCookie('adminToken', clearOpts);
                res.clearCookie('refreshToken', clearOpts);
                res.status(401).json({ success: false, message: 'Refresh token reuse detected. Session revoked.' });
                return;
            }
            await consumeRefreshJti(decodedRefresh.jti);
            if (mongoose.connection.readyState === 1) {
                const dbUser = await User.findById(decodedRefresh.id).select('-password');
                if (!dbUser) {
                    res.status(401).json({ success: false, message: 'Account not found.' });
                    return;
                }
                if ((dbUser.tokenVersion || 0) !== (decodedRefresh.tv ?? 0)) {
                    res.status(401).json({ success: false, message: 'Session has been revoked. Please log in again.' });
                    return;
                }
                activeUser = dbUser;
            }
            else {
                if (env.NODE_ENV !== 'test') {
                    res.status(503).json({ success: false, message: 'Authentication service unavailable.' });
                    return;
                }
                const minTv = await getRevokedTokenVersionFloor(decodedRefresh.id);
                if ((decodedRefresh.tv ?? 0) < minTv) {
                    res.status(401).json({ success: false, message: 'Session has been revoked. Please log in again.' });
                    return;
                }
                activeUser = req.user || {
                    _id: decodedRefresh.id,
                    id: decodedRefresh.id,
                    role: decodedRefresh.role,
                    tokenVersion: decodedRefresh.tv ?? 0,
                    name: 'Test User',
                    email: ''
                };
            }
        }
        else if (!activeUser) {
            res.status(401).json({ success: false, message: 'Not authorized to refresh session.' });
            return;
        }
        const isAdminUser = String(activeUser.role || '').toUpperCase() !== 'STUDENT';
        const token = generateToken(activeUser._id.toString(), activeUser.role, activeUser.tokenVersion || 0);
        setSessionCookie(res, token, isAdminUser);
        // Rotate refreshToken cookie so subsequent refreshes never trigger false replay detection
        const { token: nextRefreshToken } = signRefreshToken(activeUser._id.toString(), activeUser.role, activeUser.tokenVersion || 0);
        res.cookie('refreshToken', nextRefreshToken, getAuthCookieOptions(7 * 24 * 60 * 60 * 1000));
        res.status(200).json({
            success: true,
            message: 'Session refreshed successfully',
            data: {
                token,
                user: {
                    id: activeUser._id.toString(),
                    name: activeUser.name,
                    email: activeUser.email,
                    role: activeUser.role,
                    phone: activeUser.phone,
                    avatarUrl: activeUser.avatarUrl,
                    designation: activeUser.designation,
                    department: activeUser.department
                }
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const getMe = async (req, res) => {
    try {
        res.status(200).json({
            success: true,
            data: req.user
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const updateProfile = async (req, res) => {
    try {
        if (!req.user) {
            res.status(401).json({ success: false, message: 'Unauthorized' });
            return;
        }
        if (typeof req.user.save !== 'function') {
            res.status(401).json({ success: false, message: 'Authenticated user record not found in database.' });
            return;
        }
        // 1. Email update handling
        if (req.body.email !== undefined) {
            const cleanEmail = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
            if (cleanEmail) {
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
                    res.status(400).json({ success: false, message: 'Please provide a valid email format (e.g. user@gmail.com).' });
                    return;
                }
                const emailExists = await User.findOne({ email: cleanEmail, _id: { $ne: req.user._id } });
                if (emailExists) {
                    res.status(400).json({ success: false, message: 'An account is already registered with this email address.' });
                    return;
                }
                req.user.email = cleanEmail;
            }
            else {
                // User cleared email - remove it cleanly
                req.user.email = undefined;
                req.user.set('email', undefined);
            }
        }
        // 2. Phone update handling
        if (req.body.phone !== undefined) {
            const cleanPhone = req.body.phone.toString().replace(/\D/g, '').slice(-10);
            if (cleanPhone) {
                if (cleanPhone.length !== 10) {
                    res.status(400).json({ success: false, message: 'Please provide a valid 10-digit mobile number.' });
                    return;
                }
                const phoneExists = await User.findOne({ phone: cleanPhone, _id: { $ne: req.user._id } });
                if (phoneExists) {
                    res.status(400).json({ success: false, message: 'An account is already registered with this mobile number.' });
                    return;
                }
                req.user.phone = cleanPhone;
            }
        }
        const isStaffUser = String(req.user.role || '').toUpperCase() !== 'STUDENT';
        const allowedUpdates = [
            'name',
            'targetExam',
            'targetClass',
            'targetYear',
            'avatarUrl',
            ...(isStaffUser ? ['designation', 'department'] : []),
            'dob',
            'preferredLanguage',
            'city',
            'state',
            'parentName',
            'parentPhone',
            'schoolName',
            'board',
            'bio'
        ];
        allowedUpdates.forEach((field) => {
            if (req.body[field] !== undefined) {
                req.user[field] = typeof req.body[field] === 'string' ? req.body[field].trim() : req.body[field];
            }
        });
        let freshToken;
        if (req.body.password && typeof req.body.password === 'string' && req.body.password.trim().length >= 6) {
            const currentPassword = typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
            const userWithPwd = await User.findById(req.user._id).select('+password +tokenVersion');
            if (userWithPwd?.password) {
                if (!currentPassword) {
                    res.status(400).json({
                        success: false,
                        message: 'Current password is required to set a new password.'
                    });
                    return;
                }
                const isCurrentValid = await userWithPwd.comparePassword(currentPassword);
                if (!isCurrentValid) {
                    res.status(401).json({
                        success: false,
                        message: 'Current password is incorrect.'
                    });
                    return;
                }
            }
            req.user.password = req.body.password.trim();
            await req.user.save();
            freshToken = generateToken(req.user._id.toString(), req.user.role, req.user.tokenVersion || 0);
            setSessionCookie(res, freshToken, req.user.role !== 'STUDENT');
        }
        else {
            await req.user.save();
        }
        const safeUser = req.user.toJSON();
        res.status(200).json({
            success: true,
            message: 'Profile updated successfully in database',
            data: freshToken ? { ...safeUser, token: freshToken } : safeUser
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[UpdateProfile Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
export const enrollCourse = async (req, res) => {
    try {
        const { courseId } = req.body;
        if (!req.user) {
            res.status(401).json({ success: false, message: 'Unauthorized' });
            return;
        }
        if (!courseId) {
            res.status(400).json({ success: false, message: 'Please provide courseId' });
            return;
        }
        // Verify course exists and verify if course is free or requires payment
        let course = null;
        try {
            course = await Course.findById(courseId);
        }
        catch {
            course = await Course.findOne({ slug: courseId });
        }
        if (!course) {
            res.status(404).json({ success: false, message: 'Course not found' });
            return;
        }
        // Check if course requires payment
        const isFree = course.price === 0 || course.isFree === true;
        const isAdmin = req.user.role === 'SUPER_ADMIN' || req.user.role === 'ADMIN';
        if (!isFree && !isAdmin) {
            res.status(402).json({
                success: false,
                message: 'Payment required: Paid courses require successful payment verification.'
            });
            return;
        }
        const updatedUser = await User.findByIdAndUpdate(req.user._id, { $addToSet: { enrolledCourses: courseId } }, { new: true }).select('-password');
        res.status(200).json({
            success: true,
            message: 'Enrolled in course successfully',
            enrolledCourses: updatedUser?.enrolledCourses || []
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const getStudentsList = async (req, res) => {
    try {
        const pageNum = Math.max(1, Number(req.query.page) || 1);
        const limitNum = req.query.limit ? Math.min(200, Math.max(1, Number(req.query.limit))) : 0;
        const search = String(req.query.search || '').trim();
        const cacheKey = `admin:students:p${pageNum}:l${limitNum}:q${search.toLowerCase()}`;
        const { data: payload, fromCache } = await cacheCoalescedFetch(cacheKey, 60, async () => {
            const filter = { role: 'STUDENT' };
            if (search) {
                const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const re = new RegExp(escaped, 'i');
                filter.$or = [{ name: re }, { email: re }, { phone: re }, { studentId: re }];
            }
            let query = User.find(filter).select('-password').sort({ createdAt: -1 });
            if (limitNum > 0) {
                query = query.skip((pageNum - 1) * limitNum).limit(limitNum);
            }
            const [students, total] = await Promise.all([
                query.lean().maxTimeMS(5000),
                User.countDocuments(filter).maxTimeMS(4000)
            ]);
            // Collect students missing a valid phone so we can resolve them in ONE batched query (eliminates N+1 storm)
            const missingPhoneUserIds = [];
            const missingPhoneEmails = [];
            for (const s of students) {
                if (!s.phone || s.phone.includes('8287384970')) {
                    missingPhoneUserIds.push(s._id);
                    if (s.email)
                        missingPhoneEmails.push(s.email);
                }
            }
            const phoneByUserId = new Map();
            const phoneByEmail = new Map();
            if (missingPhoneUserIds.length > 0) {
                const orders = await Order.find({
                    $or: [
                        { userId: { $in: missingPhoneUserIds } },
                        ...(missingPhoneEmails.length > 0 ? [{ studentEmail: { $in: missingPhoneEmails } }] : [])
                    ],
                    studentPhone: { $exists: true, $nin: ['', null, '8287384970', '+91 82873 84970'] }
                })
                    .select('userId studentEmail studentPhone createdAt')
                    .sort({ createdAt: -1 })
                    .lean()
                    .maxTimeMS(4000);
                for (const o of orders) {
                    const clean = String(o.studentPhone || '').replace(/\D/g, '').slice(-10);
                    if (clean.length === 10 && clean !== '8287384970') {
                        if (o.userId && !phoneByUserId.has(String(o.userId))) {
                            phoneByUserId.set(String(o.userId), clean);
                        }
                        if (o.studentEmail && !phoneByEmail.has(String(o.studentEmail).toLowerCase())) {
                            phoneByEmail.set(String(o.studentEmail).toLowerCase(), clean);
                        }
                    }
                }
            }
            const bulkOps = [];
            const formattedStudents = students.map((s) => {
                const obj = { ...s };
                if (!obj.studentId) {
                    obj.studentId = `STU-${String(s._id).slice(-8).toUpperCase()}`;
                }
                if (!obj.phone || obj.phone.includes('8287384970')) {
                    const resolvedPhone = phoneByUserId.get(String(s._id)) ||
                        (s.email ? phoneByEmail.get(String(s.email).toLowerCase()) : undefined);
                    if (resolvedPhone) {
                        obj.phone = resolvedPhone;
                        bulkOps.push({
                            updateOne: { filter: { _id: s._id }, update: { $set: { phone: resolvedPhone } } }
                        });
                    }
                    else {
                        obj.phone = undefined;
                        if (s.phone && s.phone.includes('8287384970')) {
                            bulkOps.push({
                                updateOne: { filter: { _id: s._id }, update: { $unset: { phone: 1 } } }
                            });
                        }
                    }
                }
                return obj;
            });
            if (bulkOps.length > 0) {
                User.bulkWrite(bulkOps, { ordered: false }).catch(() => { });
            }
            const effectiveLimit = limitNum > 0 ? limitNum : Math.max(1, total);
            const totalPages = Math.max(1, Math.ceil(total / effectiveLimit));
            return {
                success: true,
                count: formattedStudents.length,
                total,
                pagination: {
                    page: pageNum,
                    limit: effectiveLimit,
                    total,
                    totalPages,
                    hasNextPage: pageNum < totalPages,
                    hasPrevPage: pageNum > 1
                },
                data: formattedStudents
            };
        }, { useClusterLock: true });
        res.setHeader('X-Cache', fromCache ? 'HIT' : 'MISS');
        res.status(200).json(payload);
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const getStaffList = async (req, res) => {
    try {
        const pageNum = Math.max(1, Number(req.query.page) || 1);
        const limitNum = req.query.limit ? Math.min(200, Math.max(1, Number(req.query.limit))) : 0;
        const search = String(req.query.search || '').trim();
        const cacheKey = `admin:staff:p${pageNum}:l${limitNum}:q${search.toLowerCase()}`;
        const { data: payload, fromCache } = await cacheCoalescedFetch(cacheKey, 60, async () => {
            const filter = { role: { $ne: 'STUDENT' } };
            if (search) {
                const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const re = new RegExp(escaped, 'i');
                filter.$or = [{ name: re }, { email: re }, { phone: re }, { teacherId: re }, { department: re }];
            }
            let query = User.find(filter)
                .select('-password +lockUntil +failedLoginAttempts')
                .sort({ createdAt: -1 });
            if (limitNum > 0) {
                query = query.skip((pageNum - 1) * limitNum).limit(limitNum);
            }
            const [staff, total] = await Promise.all([
                query.lean().maxTimeMS(4000),
                User.countDocuments(filter).maxTimeMS(4000)
            ]);
            const formattedStaff = staff.map((u) => {
                const isLocked = Boolean(u.lockUntil && new Date(u.lockUntil).getTime() > Date.now());
                return {
                    ...u,
                    isLocked,
                    remainingLockMinutes: isLocked ? Math.ceil((u.lockUntil.getTime() - Date.now()) / 60000) : 0
                };
            });
            const effectiveLimit = limitNum > 0 ? limitNum : Math.max(1, total);
            const totalPages = Math.max(1, Math.ceil(total / effectiveLimit));
            return {
                success: true,
                count: formattedStaff.length,
                total,
                pagination: {
                    page: pageNum,
                    limit: effectiveLimit,
                    total,
                    totalPages,
                    hasNextPage: pageNum < totalPages,
                    hasPrevPage: pageNum > 1
                },
                data: formattedStaff
            };
        }, { useClusterLock: true });
        res.setHeader('X-Cache', fromCache ? 'HIT' : 'MISS');
        res.status(200).json(payload);
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const createStudentByAdmin = async (req, res) => {
    try {
        const { name, email, phone, targetClass, targetYear, targetExam } = req.body;
        if (!name || !email) {
            res.status(400).json({ success: false, message: 'Name and email are required' });
            return;
        }
        const existing = await User.findOne({ email: email.trim().toLowerCase() });
        if (existing) {
            res.status(400).json({ success: false, message: 'A student with this email already exists' });
            return;
        }
        const cleanPhone = phone && phone.trim() ? phone.trim().replace(/\D/g, '').slice(-10) : '';
        const initialPassword = crypto.randomBytes(9).toString('base64url');
        const student = await User.create({
            name: name.trim(),
            email: email.trim().toLowerCase(),
            password: initialPassword,
            phone: cleanPhone.length === 10 ? cleanPhone : undefined,
            targetClass: targetClass || 'Class 11',
            targetYear: targetYear || 'Target JEE 2028',
            targetExam: targetExam || 'JEE Main & Advanced',
            role: 'STUDENT',
            studentId: generateStudentId()
        });
        res.status(201).json({
            success: true,
            message: 'Student created successfully',
            data: student.toJSON()
        });
    }
    catch (error) {
        if (error?.code === 11000) {
            res.status(400).json({ success: false, message: 'A student with this email or phone already exists.' });
            return;
        }
        res.status(500).json({ success: false, message: error.message });
    }
};
export const updateStudentByAdmin = async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const { name, email, phone, targetGrade, targetClass, status, targetExam, targetYear, parentRelation, parentName, parentPhone, parentAltPhone, parentEmail, city, state, address } = req.body;
        let student = null;
        if (mongoose.Types.ObjectId.isValid(id)) {
            student = await User.findById(id);
        }
        if (!student) {
            student = await User.findOne({ studentId: id });
        }
        if (!student) {
            student = await User.findOne({ email: id.toLowerCase() });
        }
        if (!student) {
            res.status(404).json({ success: false, message: 'Student account not found' });
            return;
        }
        // Security: Prevent COUNSELOR/ADMIN from modifying or suspending staff/SUPER_ADMIN via student endpoint
        if (student.role !== 'STUDENT') {
            res.status(403).json({
                success: false,
                message: 'Forbidden: Only student accounts can be updated through this endpoint.'
            });
            return;
        }
        if (name && name.trim())
            student.name = name.trim();
        if (email && email.trim())
            student.email = email.trim().toLowerCase();
        if (phone !== undefined) {
            const cleanPhone = phone ? phone.toString().replace(/\D/g, '').slice(-10) : '';
            student.phone = cleanPhone.length === 10 ? cleanPhone : undefined;
        }
        if (targetGrade || targetClass)
            student.targetClass = targetGrade || targetClass;
        if (targetExam)
            student.targetExam = targetExam;
        if (targetYear)
            student.targetYear = targetYear;
        if (parentRelation !== undefined)
            student.parentRelation = String(parentRelation || '').trim() || undefined;
        if (parentName !== undefined)
            student.parentName = String(parentName || '').trim() || undefined;
        if (parentPhone !== undefined) {
            const cleanPPhone = parentPhone ? parentPhone.toString().replace(/\D/g, '').slice(-10) : '';
            student.parentPhone = cleanPPhone.length === 10 ? cleanPPhone : undefined;
        }
        if (parentAltPhone !== undefined) {
            const cleanAlt = parentAltPhone ? parentAltPhone.toString().replace(/\D/g, '').slice(-10) : '';
            student.parentAltPhone = cleanAlt.length === 10 ? cleanAlt : undefined;
        }
        if (parentEmail !== undefined)
            student.parentEmail = String(parentEmail || '').trim().toLowerCase() || undefined;
        if (city !== undefined)
            student.city = String(city || '').trim() || undefined;
        if (state !== undefined)
            student.state = String(state || '').trim() || undefined;
        if (address !== undefined && typeof address === 'object')
            student.address = address;
        if (status !== undefined) {
            student.isSuspended = (status === 'SUSPENDED');
        }
        await student.save();
        res.status(200).json({
            success: true,
            message: 'Student updated successfully',
            data: student
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message || 'Failed to update student' });
    }
};
const VALID_STAFF_ROLES = new Set(['TEACHER', 'COUNSELOR', 'LEAD_MANAGER', 'CMS_MANAGER', 'ADMIN', 'SUPER_ADMIN']);
export const createStaffByAdmin = async (req, res) => {
    try {
        const { name, email, phone, role = 'TEACHER', department, designation, specialization, password } = req.body;
        if (!name || !email) {
            res.status(400).json({ success: false, message: 'Name and email are required' });
            return;
        }
        const cleanEmail = email.trim().toLowerCase();
        const existing = await User.findOne({ email: cleanEmail });
        if (existing) {
            res.status(400).json({ success: false, message: 'Staff member with this email already exists' });
            return;
        }
        const initialPassword = password && String(password).trim().length >= 6
            ? String(password).trim()
            : crypto.randomBytes(9).toString('base64url');
        const requestedRole = String(role || 'TEACHER').toUpperCase().replace(/[\s-]+/g, '_');
        if (!VALID_STAFF_ROLES.has(requestedRole)) {
            res.status(400).json({
                success: false,
                message: `Invalid staff role "${role}"`
            });
            return;
        }
        const normalizedRole = requestedRole;
        const callerRole = String(req.user?.role || '').toUpperCase();
        if ((normalizedRole === 'ADMIN' || normalizedRole === 'SUPER_ADMIN') && callerRole !== 'SUPER_ADMIN' && callerRole !== 'DIRECTOR') {
            res.status(403).json({
                success: false,
                message: 'Forbidden: Only SUPER_ADMIN can create an ADMIN or SUPER_ADMIN account'
            });
            return;
        }
        const staff = await User.create({
            name: name.trim(),
            email: cleanEmail,
            password: initialPassword,
            phone: phone?.trim() || undefined,
            designation: designation?.trim() || specialization?.trim() || undefined,
            department: department?.trim() || undefined,
            role: normalizedRole,
            teacherId: generateTeacherId()
        });
        const staffObj = staff.toObject();
        delete staffObj.password;
        await cacheDelPattern('admin:staff:*');
        res.status(201).json({
            success: true,
            message: 'Faculty/Staff created successfully with configured login credentials',
            data: {
                ...staffObj,
                initialPassword
            }
        });
    }
    catch (error) {
        if (error?.code === 11000) {
            res.status(400).json({ success: false, message: 'Staff member with this email or phone already exists.' });
            return;
        }
        res.status(500).json({ success: false, message: error.message });
    }
};
export const updateStaffPasswordByAdmin = async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const { password } = req.body;
        const requesterRole = String(req.user?.role || '').toUpperCase();
        const isSuperAdmin = requesterRole === 'SUPER_ADMIN' || requesterRole === 'DIRECTOR';
        if (!password || password.trim().length < 6) {
            res.status(400).json({ success: false, message: 'Password must be at least 6 characters long' });
            return;
        }
        // Support lookup by MongoDB _id or custom teacherId
        let staff = null;
        if (id.match(/^[0-9a-fA-F]{24}$/)) {
            staff = await User.findById(id).select('+password +tokenVersion');
        }
        if (!staff) {
            staff = await User.findOne({ teacherId: id }).select('+password +tokenVersion');
        }
        if (!staff) {
            staff = await User.findOne({ email: id.toLowerCase() }).select('+password +tokenVersion');
        }
        if (!staff) {
            res.status(404).json({ success: false, message: 'Faculty member not found' });
            return;
        }
        // Hierarchy check: Non-superadmins cannot modify a Super Admin, Director, or another Admin's password
        const targetRoleUpper = String(staff.role || '').toUpperCase();
        if (['SUPER_ADMIN', 'DIRECTOR', 'ADMIN'].includes(targetRoleUpper) &&
            !isSuperAdmin &&
            staff._id.toString() !== req.user?._id?.toString()) {
            res.status(403).json({
                success: false,
                message: 'Forbidden: Only a Super Admin can change another Admin or Super Admin password'
            });
            return;
        }
        staff.password = password.trim();
        staff.failedLoginAttempts = 0;
        staff.lockUntil = undefined;
        await staff.save();
        await User.findByIdAndUpdate(staff._id, {
            $set: { failedLoginAttempts: 0 },
            $unset: { lockUntil: 1 }
        });
        await cacheDelPattern('admin:staff:*');
        res.status(200).json({
            success: true,
            message: `Password successfully updated and account unlocked for ${staff.name}. They can now login at /admin/login immediately.`
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const unlockStaffByAdmin = async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const requesterRole = String(req.user?.role || '').toUpperCase();
        const isSuperAdmin = requesterRole === 'SUPER_ADMIN' || requesterRole === 'DIRECTOR';
        if (!isSuperAdmin) {
            res.status(403).json({
                success: false,
                message: 'Forbidden: Only a Super Admin can unlock administrative and faculty accounts'
            });
            return;
        }
        let staff = null;
        if (id.match(/^[0-9a-fA-F]{24}$/)) {
            staff = await User.findById(id);
        }
        if (!staff) {
            staff = await User.findOne({ teacherId: id });
        }
        if (!staff) {
            staff = await User.findOne({ email: id.toLowerCase() });
        }
        if (!staff) {
            res.status(404).json({ success: false, message: 'Staff member not found' });
            return;
        }
        // Reset failed login attempts and unlock account immediately
        await User.findByIdAndUpdate(staff._id, {
            $set: { failedLoginAttempts: 0 },
            $unset: { lockUntil: 1 }
        });
        await cacheDelPattern('admin:staff:*');
        res.status(200).json({
            success: true,
            message: `Account for ${staff.name} (${staff.email}) has been immediately unlocked and reactivated. They can now login right away without waiting.`,
            data: {
                id: staff._id,
                email: staff.email,
                name: staff.name,
                role: staff.role,
                isLocked: false,
                failedLoginAttempts: 0
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const updateStaffByAdmin = async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const { name, email, phone, role, password, department, designation, specialization, status, isSuspended } = req.body;
        const requesterRole = String(req.user?.role || '').toUpperCase();
        const isSuperAdmin = requesterRole === 'SUPER_ADMIN' || requesterRole === 'DIRECTOR';
        let staff = null;
        if (id.match(/^[0-9a-fA-F]{24}$/)) {
            staff = await User.findById(id).select('+password +tokenVersion');
        }
        if (!staff) {
            staff = await User.findOne({ teacherId: id }).select('+password +tokenVersion');
        }
        if (!staff) {
            staff = await User.findOne({ email: id.toLowerCase() }).select('+password +tokenVersion');
        }
        if (!staff) {
            res.status(404).json({ success: false, message: 'Staff member not found' });
            return;
        }
        // Hierarchy check: Cannot edit a Super Admin, Director, or another Admin unless you are a Super Admin
        const targetRoleUpper = String(staff.role || '').toUpperCase();
        if (['SUPER_ADMIN', 'DIRECTOR', 'ADMIN'].includes(targetRoleUpper) &&
            !isSuperAdmin &&
            staff._id.toString() !== req.user?._id?.toString()) {
            res.status(403).json({
                success: false,
                message: 'Forbidden: Only a Super Admin can modify an Admin or Super Admin profile'
            });
            return;
        }
        if (name)
            staff.name = name.trim();
        if (email !== undefined) {
            const cleanEmail = String(email).trim().toLowerCase();
            if (cleanEmail && cleanEmail !== staff.email) {
                const dup = await User.findOne({ email: cleanEmail, _id: { $ne: staff._id } });
                if (dup) {
                    res.status(400).json({ success: false, message: 'Another account already uses this email address.' });
                    return;
                }
                staff.email = cleanEmail;
            }
        }
        if (phone !== undefined)
            staff.phone = String(phone).trim() || undefined;
        if (department !== undefined)
            staff.department = String(department).trim() || undefined;
        if (designation !== undefined || specialization !== undefined) {
            staff.designation = String(designation ?? specialization ?? '').trim() || undefined;
        }
        if (status !== undefined) {
            staff.isSuspended = String(status).toUpperCase() === 'SUSPENDED';
        }
        else if (typeof isSuspended === 'boolean') {
            staff.isSuspended = isSuspended;
        }
        if (role) {
            const targetRole = String(role).toUpperCase().replace(/[\s-]+/g, '_');
            if (!VALID_STAFF_ROLES.has(targetRole)) {
                res.status(400).json({
                    success: false,
                    message: `Invalid staff role "${role}"`
                });
                return;
            }
            if ((targetRole === 'SUPER_ADMIN' || targetRole === 'ADMIN') && !isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    message: 'Forbidden: Only a Super Admin can promote a user to ADMIN or SUPER_ADMIN'
                });
                return;
            }
            if (req.user && staff._id.toString() === req.user._id.toString() && targetRole !== String(staff.role || '').toUpperCase()) {
                res.status(400).json({
                    success: false,
                    message: 'Operation not permitted: You cannot change your own role'
                });
                return;
            }
            if (targetRole !== String(staff.role || '').toUpperCase()) {
                staff.tokenVersion = (staff.tokenVersion || 0) + 1;
            }
            staff.role = targetRole;
        }
        if (password && password.trim().length >= 6) {
            staff.password = password.trim();
        }
        await staff.save();
        await cacheDelPattern('admin:staff:*');
        const safeStaff = staff.toObject();
        delete safeStaff.password;
        res.status(200).json({ success: true, message: 'Staff details updated successfully', data: safeStaff });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const deleteUserByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        const idStr = String(id || '').trim();
        const requesterRole = String(req.user?.role || '').toUpperCase();
        const isSuperAdmin = requesterRole === 'SUPER_ADMIN' || requesterRole === 'DIRECTOR';
        const isAdminOrSuper = isSuperAdmin || requesterRole === 'ADMIN';
        if (!isAdminOrSuper) {
            res.status(403).json({
                success: false,
                message: 'Forbidden: Only an Admin or Super Admin can delete student accounts'
            });
            return;
        }
        const isObjectId = mongoose.Types.ObjectId.isValid(idStr);
        const targetUser = await User.findOne(isObjectId
            ? { $or: [{ _id: idStr }, { teacherId: idStr }, { studentId: idStr }, { email: idStr.toLowerCase() }] }
            : { $or: [{ teacherId: idStr }, { studentId: idStr }, { email: idStr.toLowerCase() }] });
        if (!targetUser) {
            res.status(404).json({ success: false, message: 'User not found' });
            return;
        }
        if (String(targetUser.role || '').toUpperCase() !== 'STUDENT' && !isSuperAdmin) {
            res.status(403).json({
                success: false,
                message: 'Forbidden: Only a Super Admin can delete staff or admin accounts'
            });
            return;
        }
        // Root super admin protection
        if (targetUser.email === 'ritikweb30@gmail.com' || targetUser.email === 'dharmendra@dkacademy.com') {
            res.status(403).json({
                success: false,
                message: 'Security violation: Root founder and director accounts cannot be deleted'
            });
            return;
        }
        // Prevent self-deletion
        if (req.user && targetUser._id.toString() === req.user._id.toString()) {
            res.status(400).json({
                success: false,
                message: 'Operation not permitted: You cannot delete your own active administrative account'
            });
            return;
        }
        await User.findByIdAndDelete(targetUser._id);
        res.status(200).json({
            success: true,
            message: 'User deleted successfully',
            deleted: { id: targetUser._id, name: targetUser.name, email: targetUser.email }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * ─────────────────────────────────────────────────────────────────────────────
 * PASSWORD RECOVERY & OTP WORKFLOW (Hostinger SMTP / Nodemailer)
 * ─────────────────────────────────────────────────────────────────────────────
 */
const resolveRecoveryTarget = (body) => {
    const raw = (body?.phone || body?.email || body?.identifier || '').toString().trim();
    if (!raw)
        return { channel: null, value: '' };
    if (raw.includes('@')) {
        const cleanEmail = raw.toLowerCase();
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            return { channel: 'email', value: cleanEmail };
        }
        return { channel: null, value: '' };
    }
    const cleanPhone = normalizeIndianPhone(raw);
    if (cleanPhone) {
        return { channel: 'sms', value: cleanPhone };
    }
    return { channel: null, value: '' };
};
const findUserForRecovery = async (channel, value, selectFields) => {
    if (channel === 'email') {
        return User.findOne({ email: value }).select(selectFields);
    }
    return User.findOne({
        $or: [
            { phone: value },
            { phone: `+91${value}` },
            { phone: `91${value}` },
            { phone: `0${value}` }
        ]
    }).select(selectFields);
};
export const forgotPassword = async (req, res) => {
    try {
        const { channel, value } = resolveRecoveryTarget(req.body);
        if (!channel || !value) {
            res.status(400).json({
                success: false,
                message: 'Please provide a valid registered email address or 10-digit mobile number.'
            });
            return;
        }
        const user = await findUserForRecovery(channel, value, '+resetPasswordOtp +resetPasswordExpires +resetPasswordAttempts');
        if (!user) {
            // Security: Return generic 200 response to prevent email/phone account enumeration
            const maskedFallback = channel === 'sms'
                ? maskIndianPhone(value)
                : value.replace(/^(.)(.*)(@.*)$/, (_m, a, b, c) => `${a}${'*'.repeat(Math.min(b.length, 5))}${c}`);
            res.status(200).json({
                success: true,
                message: `If an account exists for ${maskedFallback}, a 6-digit recovery OTP has been sent. Valid for 5 minutes.`,
                data: {
                    channel,
                    maskedTarget: maskedFallback,
                    ...(channel === 'sms' ? { maskedPhone: maskedFallback } : { maskedEmail: maskedFallback }),
                    expiresInSeconds: 300
                }
            });
            return;
        }
        if (user.isSuspended) {
            res.status(403).json({
                success: false,
                message: 'Your account has been suspended. Please contact support.'
            });
            return;
        }
        // Cooldown check: prevent requesting more than once every 45 seconds
        if (user.resetPasswordExpires &&
            user.resetPasswordExpires.getTime() - Date.now() > 4 * 60 * 1000 + 15 * 1000) {
            res.status(429).json({
                success: false,
                message: 'Please wait 45 seconds before requesting another recovery code.'
            });
            return;
        }
        // Generate cryptographically secure 6-digit numeric OTP
        const rawOtp = crypto.randomInt(100000, 1000000).toString();
        // Hash OTP before storing in database
        const salt = await bcrypt.genSalt(10);
        const hashedOtp = await bcrypt.hash(rawOtp, salt);
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes short-lived expiry
        if (channel === 'sms') {
            const managedRes = await sendFast2SmsManagedOtp(value);
            if (managedRes.success) {
                user.resetPasswordOtp = '__FAST2SMS_MANAGED__';
                user.resetPasswordExpires = expiresAt;
                user.resetPasswordAttempts = 0;
                await user.save();
                await PhoneOtp.findOneAndUpdate({ phone: value, purpose: 'FORGOT_PASSWORD' }, {
                    $set: {
                        otpHash: '__FAST2SMS_MANAGED__',
                        attempts: 0,
                        verified: false,
                        expiresAt
                    }
                }, { upsert: true }).catch((e) => logger.warn({ err: e?.message }, '[PhoneOtp] Upsert warning'));
            }
            else {
                const smsResult = await sendFast2SmsOtp(value, rawOtp);
                if (!smsResult.success) {
                    const rawErr = smsResult.error || managedRes.error || '';
                    logger.error({ err: rawErr, phone: maskIndianPhone(value) }, '[Auth] Fast2SMS OTP dispatch failed');
                    const isVendorBillingOrConfigError = /100\s*inr|transaction|api\s*route|api\s*key|authorization|insufficient|balance|wallet|recharge|blacklisted|dlt/i.test(rawErr);
                    res.status(502).json({
                        success: false,
                        message: !rawErr || isVendorBillingOrConfigError
                            ? 'Mobile SMS OTP service is temporarily unavailable. Please try recovering with your registered email address.'
                            : rawErr
                    });
                    return;
                }
                user.resetPasswordOtp = hashedOtp;
                user.resetPasswordExpires = expiresAt;
                user.resetPasswordAttempts = 0;
                await user.save();
                await PhoneOtp.findOneAndUpdate({ phone: value, purpose: 'FORGOT_PASSWORD' }, {
                    $set: {
                        otpHash: hashedOtp,
                        attempts: 0,
                        verified: false,
                        expiresAt
                    }
                }, { upsert: true }).catch((e) => logger.warn({ err: e?.message }, '[PhoneOtp] Upsert warning'));
            }
            const maskedPhone = maskIndianPhone(value);
            res.status(200).json({
                success: true,
                message: `A 6-digit recovery OTP has been sent via SMS to ${maskedPhone}. Valid for 5 minutes.`,
                data: {
                    channel: 'sms',
                    maskedTarget: maskedPhone,
                    maskedPhone,
                    expiresInSeconds: 300
                }
            });
            return;
        }
        user.resetPasswordOtp = hashedOtp;
        user.resetPasswordExpires = expiresAt;
        user.resetPasswordAttempts = 0;
        await user.save();
        const targetEmail = user.email || value;
        // Send email via Nodemailer
        const emailResult = await sendPasswordResetOtpEmail(targetEmail, user.name, rawOtp);
        if (!emailResult.success) {
            logger.error({ err: emailResult.error, to: targetEmail }, '[Auth] OTP email dispatch warning: check Hostinger SMTP configuration');
        }
        // Masked email for UI display e.g. "stu***@gmail.com"
        const maskedEmail = targetEmail.replace(/^(.)(.*)(@.*)$/, (_m, a, b, c) => `${a}${'*'.repeat(Math.min(b.length, 5))}${c}`);
        res.status(200).json({
            success: true,
            message: `A 6-digit recovery OTP has been sent to your registered email (${maskedEmail}). Valid for 5 minutes.`,
            data: {
                channel: 'email',
                maskedTarget: maskedEmail,
                maskedEmail,
                expiresInSeconds: 300
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const verifyResetOtp = async (req, res) => {
    try {
        const { otp } = req.body;
        const cleanOtp = (otp || '').toString().trim();
        const { channel, value } = resolveRecoveryTarget(req.body);
        if (!cleanOtp || cleanOtp.length !== 6) {
            res.status(400).json({ success: false, message: 'Please enter the 6-digit recovery code.' });
            return;
        }
        if (!channel || !value) {
            res.status(400).json({ success: false, message: 'Registered email address or mobile number is required.' });
            return;
        }
        const user = await findUserForRecovery(channel, value, '+resetPasswordOtp +resetPasswordExpires +resetPasswordAttempts');
        if (!user || !user.resetPasswordOtp || !user.resetPasswordExpires) {
            res.status(400).json({
                success: false,
                message: 'No active password recovery request found. Please request a new code.'
            });
            return;
        }
        if (user.isSuspended) {
            res.status(403).json({ success: false, message: 'Your account has been suspended. Please contact support.' });
            return;
        }
        // Check expiration
        if (user.resetPasswordExpires.getTime() < Date.now()) {
            res.status(400).json({
                success: false,
                message: 'The recovery code has expired. Please request a new code.'
            });
            return;
        }
        // Check attempt lockout
        if ((user.resetPasswordAttempts || 0) >= 5) {
            user.resetPasswordOtp = undefined;
            user.resetPasswordExpires = undefined;
            user.resetPasswordAttempts = 0;
            await user.save();
            res.status(429).json({
                success: false,
                message: 'Too many incorrect attempts. Recovery session cancelled. Please request a new code.'
            });
            return;
        }
        // Verify OTP
        if (channel === 'sms' && user.resetPasswordOtp === '__FAST2SMS_MANAGED__') {
            const verifyRes = await verifyFast2SmsManagedOtp(value, cleanOtp);
            if (!verifyRes.success) {
                user.resetPasswordAttempts = (user.resetPasswordAttempts || 0) + 1;
                await user.save();
                res.status(verifyRes.statusCode === 404 ? 404 : 400).json({
                    success: false,
                    message: verifyRes.message || 'Invalid OTP'
                });
                return;
            }
            const salt = await bcrypt.genSalt(10);
            const verifiedHash = await bcrypt.hash(cleanOtp, salt);
            await PhoneOtp.findOneAndUpdate({ phone: value, purpose: 'FORGOT_PASSWORD' }, { $set: { verified: true, otpHash: verifiedHash } }).catch(() => { });
        }
        else {
            const isOtpValid = await bcrypt.compare(cleanOtp, user.resetPasswordOtp);
            if (!isOtpValid) {
                const updatedUser = await User.findByIdAndUpdate(user._id, { $inc: { resetPasswordAttempts: 1 } }, { returnDocument: 'after', select: '+resetPasswordAttempts' });
                const attempts = updatedUser?.resetPasswordAttempts || (user.resetPasswordAttempts || 0) + 1;
                if (attempts >= 5) {
                    await User.findByIdAndUpdate(user._id, {
                        $unset: { resetPasswordOtp: 1, resetPasswordExpires: 1 },
                        $set: { resetPasswordAttempts: 0 }
                    });
                    res.status(429).json({
                        success: false,
                        message: 'Too many incorrect attempts. Recovery session cancelled. Please request a new code.'
                    });
                    return;
                }
                const remainingAttempts = Math.max(0, 5 - attempts);
                res.status(400).json({
                    success: false,
                    message: `Incorrect recovery code. ${remainingAttempts} attempt${remainingAttempts === 1 ? '' : 's'} remaining.`
                });
                return;
            }
        }
        res.status(200).json({
            success: true,
            message: 'Recovery code verified successfully. Please enter your new password.'
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const resetPassword = async (req, res) => {
    try {
        const { otp, newPassword, password } = req.body;
        const finalPassword = (newPassword || password || '').toString().trim();
        const cleanOtp = (otp || '').toString().trim();
        const { channel, value } = resolveRecoveryTarget(req.body);
        if (!finalPassword || finalPassword.length < 6) {
            res.status(400).json({
                success: false,
                message: 'New password must be at least 6 characters long.'
            });
            return;
        }
        if (!cleanOtp || cleanOtp.length !== 6) {
            res.status(400).json({ success: false, message: 'Valid 6-digit recovery code is required.' });
            return;
        }
        if (!channel || !value) {
            res.status(400).json({ success: false, message: 'Registered email address or mobile number is required.' });
            return;
        }
        const user = await findUserForRecovery(channel, value, '+password +tokenVersion +resetPasswordOtp +resetPasswordExpires +resetPasswordAttempts');
        if (!user || !user.resetPasswordOtp || !user.resetPasswordExpires) {
            res.status(400).json({
                success: false,
                message: 'Recovery session expired or not found. Please request a new code.'
            });
            return;
        }
        if (user.isSuspended) {
            res.status(403).json({ success: false, message: 'Your account has been suspended. Please contact support.' });
            return;
        }
        if (user.resetPasswordExpires.getTime() < Date.now()) {
            res.status(400).json({
                success: false,
                message: 'Recovery code has expired. Please request a new code.'
            });
            return;
        }
        // Enforce attempt lockout on resetPassword as well (prevents direct OTP brute-force bypassing verifyResetOtp)
        if ((user.resetPasswordAttempts || 0) >= 5) {
            user.resetPasswordOtp = undefined;
            user.resetPasswordExpires = undefined;
            user.resetPasswordAttempts = 0;
            await user.save();
            res.status(429).json({
                success: false,
                message: 'Too many incorrect attempts. Recovery session cancelled. Please request a new code.'
            });
            return;
        }
        // Verify OTP again
        if (channel === 'sms' && user.resetPasswordOtp === '__FAST2SMS_MANAGED__') {
            const phoneOtpDoc = await PhoneOtp.findOne({ phone: value, purpose: 'FORGOT_PASSWORD' }).select('+otpHash');
            const alreadyVerified = phoneOtpDoc?.verified &&
                phoneOtpDoc.otpHash !== '__FAST2SMS_MANAGED__' &&
                (await bcrypt.compare(cleanOtp, phoneOtpDoc.otpHash));
            if (!alreadyVerified) {
                const verifyRes = await verifyFast2SmsManagedOtp(value, cleanOtp);
                if (!verifyRes.success) {
                    await User.findByIdAndUpdate(user._id, { $inc: { resetPasswordAttempts: 1 } });
                    res.status(verifyRes.statusCode === 404 ? 404 : 400).json({
                        success: false,
                        message: verifyRes.message || 'Invalid recovery code.'
                    });
                    return;
                }
            }
            await PhoneOtp.deleteOne({ phone: value, purpose: 'FORGOT_PASSWORD' }).catch(() => { });
        }
        else {
            const isOtpValid = await bcrypt.compare(cleanOtp, user.resetPasswordOtp);
            if (!isOtpValid) {
                const updatedUser = await User.findByIdAndUpdate(user._id, { $inc: { resetPasswordAttempts: 1 } }, { returnDocument: 'after', select: '+resetPasswordAttempts' });
                const attempts = updatedUser?.resetPasswordAttempts || (user.resetPasswordAttempts || 0) + 1;
                const remainingAttempts = Math.max(0, 5 - attempts);
                res.status(400).json({
                    success: false,
                    message: `Invalid recovery code. ${remainingAttempts} attempt${remainingAttempts === 1 ? '' : 's'} remaining.`
                });
                return;
            }
        }
        // Set new password
        user.password = finalPassword;
        // Reset recovery fields and unlock account if previously locked
        user.resetPasswordOtp = undefined;
        user.resetPasswordExpires = undefined;
        user.resetPasswordAttempts = 0;
        user.failedLoginAttempts = 0;
        user.lockUntil = undefined;
        await user.save();
        // Generate fresh JWT token with the proper cookie namespace for student vs staff
        const staffRoles = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'LEAD_MANAGER', 'COUNSELOR'];
        const isStaff = staffRoles.includes(user.role);
        const token = generateToken(user._id.toString(), user.role, user.tokenVersion || 0);
        setSessionCookie(res, token, isStaff);
        res.status(200).json({
            success: true,
            message: 'Password successfully updated! You can now log in with your new password.',
            data: {
                _id: user._id,
                studentId: user.studentId,
                name: user.name,
                email: user.email,
                phone: user.phone,
                role: user.role,
                token
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const checkRecoveryPhone = async (req, res) => {
    try {
        const rawPhone = (req.body.phone || req.body.identifier || '').toString().trim();
        const tenDigits = normalizeIndianPhone(rawPhone);
        if (!tenDigits) {
            res.status(400).json({
                success: false,
                message: 'Please enter a valid 10-digit Indian mobile number.'
            });
            return;
        }
        const user = await findUserForRecovery('sms', tenDigits, '_id name phone');
        if (!user) {
            res.status(404).json({
                success: false,
                message: 'No account is registered with this mobile number. Please check your number or sign up.'
            });
            return;
        }
        res.status(200).json({
            success: true,
            message: 'Registered mobile number verified.',
            data: {
                phone: tenDigits,
                maskedPhone: maskIndianPhone(tenDigits)
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const resetPasswordWithFirebase = async (req, res) => {
    try {
        const rawPhone = (req.body.phone || req.body.identifier || '').toString().trim();
        const firebaseToken = (req.body.firebaseToken || '').toString().trim();
        const finalPassword = (req.body.newPassword || req.body.password || '').toString().trim();
        const tenDigits = normalizeIndianPhone(rawPhone);
        if (!tenDigits) {
            res.status(400).json({ success: false, message: 'Valid 10-digit mobile number is required.' });
            return;
        }
        if (!firebaseToken) {
            res.status(400).json({ success: false, message: 'Firebase verification token is required.' });
            return;
        }
        if (!finalPassword || finalPassword.length < 6) {
            res.status(400).json({ success: false, message: 'New password must be at least 6 characters long.' });
            return;
        }
        const tokenDigest = crypto.createHash('sha256').update(firebaseToken).digest('hex');
        const replayCacheKey = `fb_recovery_used:${tokenDigest}`;
        const existingReplay = usedFirebaseRecoveryTokens.has(tokenDigest) || Boolean(await cacheGet(replayCacheKey));
        if (existingReplay) {
            res.status(401).json({
                success: false,
                message: 'This verification token has already been used. Please verify your OTP again.'
            });
            return;
        }
        let verifiedFirebase;
        try {
            verifiedFirebase = await verifyFirebaseIdToken(firebaseToken, { maxAuthAgeSeconds: 900 });
        }
        catch (verifyErr) {
            logger.warn({ err: verifyErr?.message }, '[Auth] Firebase token verification failed');
            res.status(401).json({
                success: false,
                message: 'Mobile OTP verification expired or invalid. Please verify your OTP again.'
            });
            return;
        }
        if (!verifiedFirebase.phone_number) {
            res.status(403).json({
                success: false,
                message: 'Verified Firebase token does not contain a phone number.'
            });
            return;
        }
        const firebaseTenDigits = normalizeIndianPhone(verifiedFirebase.phone_number);
        if (!firebaseTenDigits || firebaseTenDigits !== tenDigits) {
            res.status(403).json({
                success: false,
                message: 'Verified phone number does not match the recovery account.'
            });
            return;
        }
        const user = await findUserForRecovery('sms', tenDigits, '+password +tokenVersion');
        if (!user) {
            res.status(404).json({
                success: false,
                message: 'No account is registered with this mobile number.'
            });
            return;
        }
        if (user.isSuspended) {
            res.status(403).json({
                success: false,
                message: 'Your account has been suspended. Please contact support.'
            });
            return;
        }
        // Mark Firebase token as consumed BEFORE updating password to block concurrent replays
        if (usedFirebaseRecoveryTokens.size >= 5000) {
            const nowMs = Date.now();
            for (const [k, exp] of usedFirebaseRecoveryTokens.entries()) {
                if (exp <= nowMs)
                    usedFirebaseRecoveryTokens.delete(k);
                if (usedFirebaseRecoveryTokens.size < 4500)
                    break;
            }
        }
        usedFirebaseRecoveryTokens.set(tokenDigest, Date.now() + 15 * 60 * 1000);
        await cacheSet(replayCacheKey, true, 900);
        user.password = finalPassword;
        user.resetPasswordOtp = undefined;
        user.resetPasswordExpires = undefined;
        user.resetPasswordAttempts = 0;
        user.failedLoginAttempts = 0;
        user.lockUntil = undefined;
        await user.save();
        const staffRoles = ['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'CMS_MANAGER', 'LEAD_MANAGER', 'COUNSELOR'];
        const isStaff = staffRoles.includes(user.role);
        const token = generateToken(user._id.toString(), user.role, user.tokenVersion || 0);
        setSessionCookie(res, token, isStaff);
        res.status(200).json({
            success: true,
            message: 'Password successfully updated! You can now log in with your new password.',
            data: {
                _id: user._id,
                studentId: user.studentId,
                name: user.name,
                email: user.email,
                phone: user.phone,
                role: user.role,
                token
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
// In-memory fallback store for signup email OTPs and Firebase recovery replay protection
const signupOtpMemoryStore = new Map();
const usedFirebaseRecoveryTokens = new Map();
const hashSignupOtp = (otp) => crypto.createHash('sha256').update(`${otp}:${env.JWT_SECRET}`).digest('hex');
export const sendSignupOtp = async (req, res) => {
    try {
        const { name, email, phone } = req.body;
        const cleanEmail = String(email || '').trim().toLowerCase();
        const rawPhone = phone ? String(phone).replace(/\D/g, '').slice(-10) : '';
        if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
            return;
        }
        const emailExists = await User.findOne({ email: cleanEmail }).select('_id').lean();
        if (emailExists) {
            res.status(400).json({ success: false, message: 'An account already exists with this email address.' });
            return;
        }
        if (rawPhone && rawPhone.length === 10) {
            const phoneExists = await User.findOne({ phone: rawPhone }).select('_id').lean();
            if (phoneExists) {
                res.status(400).json({ success: false, message: 'An account is already registered with this phone number.' });
                return;
            }
        }
        const otp = String(crypto.randomInt(100000, 1000000));
        const payload = {
            hash: hashSignupOtp(otp),
            expiresAt: Date.now() + 5 * 60 * 1000,
            attempts: 0
        };
        if (signupOtpMemoryStore.size >= 5000) {
            const nowMs = Date.now();
            for (const [k, v] of signupOtpMemoryStore.entries()) {
                if (v.expiresAt <= nowMs)
                    signupOtpMemoryStore.delete(k);
                if (signupOtpMemoryStore.size < 4500)
                    break;
            }
        }
        const cacheKey = `signup_otp:${cleanEmail}`;
        await cacheSet(cacheKey, payload, 300);
        signupOtpMemoryStore.set(cleanEmail, payload);
        const mailRes = await sendSignupOtpEmail(cleanEmail, String(name || 'Aspirant'), otp);
        if (!mailRes.success) {
            await cacheDel(cacheKey).catch(() => { });
            signupOtpMemoryStore.delete(cleanEmail);
            res.status(500).json({
                success: false,
                message: mailRes.error || 'Failed to send OTP email. Please try again.'
            });
            return;
        }
        res.status(200).json({
            success: true,
            message: 'OTP sent to your email!',
            deliveredVia: mailRes.deliveredVia
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message || 'Unable to send OTP.' });
    }
};
export const verifySignupOtp = async (req, res) => {
    try {
        const { email, otp } = req.body;
        const cleanEmail = String(email || '').trim().toLowerCase();
        const cleanOtp = String(otp || '').trim();
        if (!cleanEmail || !/^\d{6}$/.test(cleanOtp)) {
            res.status(400).json({ success: false, message: 'Please enter the 6-digit OTP sent to your email.' });
            return;
        }
        const cacheKey = `signup_otp:${cleanEmail}`;
        const stored = (await cacheGet(cacheKey)) || signupOtpMemoryStore.get(cleanEmail) || null;
        if (!stored || Date.now() > stored.expiresAt) {
            await cacheDel(cacheKey);
            signupOtpMemoryStore.delete(cleanEmail);
            res.status(400).json({ success: false, message: 'OTP has expired. Please request a new OTP.' });
            return;
        }
        if (stored.attempts >= 5) {
            await cacheDel(cacheKey);
            signupOtpMemoryStore.delete(cleanEmail);
            res.status(429).json({ success: false, message: 'Too many invalid attempts. Please request a new OTP.' });
            return;
        }
        const expectedHash = hashSignupOtp(cleanOtp);
        const storedBuf = Buffer.from(String(stored.hash || ''), 'hex');
        const expectedBuf = Buffer.from(expectedHash, 'hex');
        const isMatch = storedBuf.length === expectedBuf.length && crypto.timingSafeEqual(storedBuf, expectedBuf);
        if (!isMatch) {
            const updated = { ...stored, attempts: stored.attempts + 1 };
            if (updated.attempts >= 5) {
                await cacheDel(cacheKey);
                signupOtpMemoryStore.delete(cleanEmail);
                res.status(429).json({ success: false, message: 'Too many invalid attempts. Please request a new OTP.' });
                return;
            }
            const ttlSec = Math.max(30, Math.ceil((stored.expiresAt - Date.now()) / 1000));
            await cacheSet(cacheKey, updated, ttlSec);
            signupOtpMemoryStore.set(cleanEmail, updated);
            res.status(400).json({ success: false, message: 'Invalid OTP. Please check your email and try again.' });
            return;
        }
        await cacheDel(cacheKey);
        signupOtpMemoryStore.delete(cleanEmail);
        res.status(200).json({
            success: true,
            message: 'Email OTP verified successfully!'
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message || 'OTP verification failed.' });
    }
};
