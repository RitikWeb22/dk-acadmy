import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { User } from '../models/User.js';
const cleanTokenValue = (raw) => {
    if (typeof raw !== 'string')
        return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'null' || trimmed === 'undefined')
        return undefined;
    return trimmed;
};
const extractToken = (req) => {
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        const bearer = cleanTokenValue(req.headers.authorization.slice(7));
        if (bearer)
            return bearer;
    }
    const headerToken = cleanTokenValue(req.headers['x-access-token']);
    if (headerToken) {
        return headerToken;
    }
    const cookies = req.cookies;
    if (cookies && typeof cookies === 'object') {
        const adminHeader = String(req.headers['x-admin-request'] || '').toLowerCase();
        const isAdminContext = adminHeader === 'true';
        const isExplicitStudentContext = adminHeader === 'false';
        if (isAdminContext) {
            // Admin requests must prioritize adminToken cookie and never silently downgrade to a student cookie
            return cleanTokenValue(cookies.adminToken);
        }
        if (isExplicitStudentContext) {
            // Explicit student requests (e.g., student logout) must never accidentally pick up adminToken
            return cleanTokenValue(cookies.token);
        }
        const studentCookie = cleanTokenValue(cookies.token);
        if (studentCookie)
            return studentCookie;
        const adminCookie = cleanTokenValue(cookies.adminToken);
        if (adminCookie)
            return adminCookie;
    }
    // Security: Never accept authentication tokens in URL query parameters (prevents log/Referer leakage)
    return undefined;
};
const isTokenRevokedForUser = (decoded, user) => {
    const currentVersion = user.tokenVersion || 0;
    if (typeof decoded.tv === 'number') {
        if (decoded.tv !== currentVersion)
            return true;
    }
    else if (currentVersion > 0) {
        // Legacy token without tv claim is invalidated once user logs out or rotates password
        return true;
    }
    if (user.passwordChangedAt && decoded.iat) {
        const changedAtMs = new Date(user.passwordChangedAt).getTime();
        if (decoded.iat * 1000 < changedAtMs) {
            return true;
        }
    }
    return false;
};
export const protect = async (req, res, next) => {
    const token = extractToken(req);
    if (!token) {
        if (env.NODE_ENV === 'development' &&
            process.env.ALLOW_DEV_ADMIN_BYPASS === 'true' &&
            req.headers['x-admin-request'] === 'true') {
            req.user = {
                _id: new mongoose.Types.ObjectId(),
                id: 'dev_admin_root',
                role: 'SUPER_ADMIN',
                name: 'System Administrator',
                email: 'director@dkacademy.com'
            };
            next();
            return;
        }
        res.status(401).json({ success: false, message: 'Not authorized, no access token provided.' });
        return;
    }
    try {
        const secret = env.JWT_SECRET;
        // Explicitly enforce HS256 algorithm and reject none/tampered tokens
        const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
        if (!decoded || !decoded.id) {
            res.status(401).json({ success: false, message: 'Malformed authentication token payload.' });
            return;
        }
        if (mongoose.connection.readyState !== 1) {
            // Only permit stateless mock verification in automated unit tests without DB
            if (env.NODE_ENV === 'test') {
                req.user = {
                    _id: decoded.id,
                    id: decoded.id,
                    role: (decoded.role || 'STUDENT')
                };
                next();
                return;
            }
            res.status(503).json({
                success: false,
                message: 'Authentication service temporarily unavailable. Please retry shortly.'
            });
            return;
        }
        if (!mongoose.Types.ObjectId.isValid(decoded.id)) {
            if (env.NODE_ENV === 'test') {
                req.user = {
                    _id: decoded.id,
                    id: decoded.id,
                    role: (decoded.role || 'STUDENT')
                };
                next();
                return;
            }
            res.status(401).json({ success: false, message: 'Invalid authentication token subject.' });
            return;
        }
        const user = await User.findById(decoded.id).select('-password +tokenVersion +passwordChangedAt');
        if (!user) {
            res.status(401).json({ success: false, message: 'The user belonging to this token no longer exists.' });
            return;
        }
        if (user.isSuspended) {
            res.status(403).json({ success: false, message: 'Your account has been suspended. Please contact support.' });
            return;
        }
        if (isTokenRevokedForUser(decoded, user)) {
            res.status(401).json({
                success: false,
                message: 'Session has been invalidated. Please sign in again.'
            });
            return;
        }
        req.user = user;
        next();
    }
    catch (error) {
        res.status(401).json({
            success: false,
            message: error?.name === 'TokenExpiredError' ? 'Session expired. Please sign in again.' : 'Invalid authentication token signature.'
        });
    }
};
/**
 * Optional Authentication: Populates req.user if a valid, non-revoked token is provided,
 * but does not reject unauthenticated visitors (e.g., public catalog / checkout flows).
 */
export const optionalProtect = async (req, _res, next) => {
    const token = extractToken(req);
    if (!token) {
        return next();
    }
    try {
        const secret = env.JWT_SECRET;
        const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
        if (decoded?.id) {
            if (mongoose.connection.readyState !== 1) {
                if (env.NODE_ENV === 'test') {
                    req.user = {
                        _id: decoded.id,
                        id: decoded.id,
                        role: (decoded.role || 'STUDENT')
                    };
                }
                return next();
            }
            if (mongoose.Types.ObjectId.isValid(decoded.id)) {
                const user = await User.findById(decoded.id).select('-password +tokenVersion +passwordChangedAt');
                if (user && !user.isSuspended && !isTokenRevokedForUser(decoded, user)) {
                    req.user = user;
                }
            }
        }
    }
    catch {
        // Ignore invalid optional tokens
    }
    next();
};
export const directoryProtect = async (req, res, next) => {
    protect(req, res, (err) => {
        if (err)
            return next(err);
        authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'LEAD_MANAGER', 'TEACHER', 'COUNSELOR')(req, res, next);
    });
};
export const authorize = (...roles) => {
    return (req, res, next) => {
        const rawRole = String(req.user?.role || '').toUpperCase().replace(/[\s_-]+/g, '_');
        // Super admin has unrestricted authorization
        if (rawRole === 'SUPER_ADMIN' || rawRole === 'DIRECTOR') {
            next();
            return;
        }
        // Map role aliases
        let userRole = rawRole;
        if (rawRole === 'AUTHOR' || rawRole === 'CONTENT_MANAGER' || rawRole === 'CONTENT_AUTHOR') {
            userRole = 'CMS_MANAGER';
        }
        else if (rawRole === 'FACULTY' || rawRole === 'HOD' || rawRole === 'LEAD_HOD' || rawRole === 'PROFESSOR') {
            userRole = 'TEACHER';
        }
        const normalizedRoles = roles.map((r) => r.toUpperCase().replace(/[\s_-]+/g, '_'));
        const isAuthorized = normalizedRoles.includes(userRole) || normalizedRoles.includes(rawRole);
        if (!req.user || !isAuthorized) {
            res.status(403).json({
                success: false,
                message: `Role (${req.user?.role}) is not authorized to access this resource`
            });
            return;
        }
        next();
    };
};
