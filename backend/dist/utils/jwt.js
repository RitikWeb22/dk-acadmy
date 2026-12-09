import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { env } from '../config/env.js';
export const JWT_ISSUER = 'dk-academy-api';
export const JWT_AUDIENCE = 'dk-academy-client';
export const ALLOWED_JWT_ALGORITHMS = ['HS256'];
const getAccessSigningKey = () => env.JWT_SECRET;
const getRefreshSigningKey = () => crypto.createHmac('sha256', env.JWT_SECRET).update('dk-academy:refresh:v1').digest('hex');
const getHlsSigningKey = () => crypto.createHmac('sha256', env.JWT_SECRET).update('dk-academy:hls:v1').digest('hex');
export const signAccessToken = (id, role, tokenVersion = 0) => {
    return jwt.sign({
        id,
        role,
        tv: tokenVersion,
        purpose: 'access_session',
        jti: uuidv4()
    }, getAccessSigningKey(), {
        algorithm: 'HS256',
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expiresIn: '1d'
    });
};
export const verifyAccessToken = (token) => {
    const decoded = jwt.verify(token, getAccessSigningKey(), {
        algorithms: ALLOWED_JWT_ALGORITHMS,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE
    });
    if (!decoded || decoded.purpose !== 'access_session' || !decoded.id) {
        throw new Error('Invalid access token purpose or subject');
    }
    return decoded;
};
export const signRefreshToken = (id, role, tokenVersion = 0) => {
    const jti = uuidv4();
    const token = jwt.sign({
        id,
        role,
        tv: tokenVersion,
        purpose: 'refresh_session',
        jti
    }, getRefreshSigningKey(), {
        algorithm: 'HS256',
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expiresIn: '7d'
    });
    return { token, jti };
};
export const verifyRefreshToken = (token) => {
    const decoded = jwt.verify(token, getRefreshSigningKey(), {
        algorithms: ALLOWED_JWT_ALGORITHMS,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE
    });
    if (!decoded || decoded.purpose !== 'refresh_session' || !decoded.id || !decoded.jti) {
        throw new Error('Invalid refresh token purpose or claims');
    }
    return decoded;
};
export const signHlsPlaybackToken = (payload) => {
    return jwt.sign({
        ...payload,
        purpose: 'hls_playback'
    }, getHlsSigningKey(), {
        algorithm: 'HS256',
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expiresIn: '15m'
    });
};
export const verifyHlsPlaybackToken = (token) => {
    const decoded = jwt.verify(token, getHlsSigningKey(), {
        algorithms: ALLOWED_JWT_ALGORITHMS,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE
    });
    if (!decoded || decoded.purpose !== 'hls_playback' || !decoded.sessionId || !decoded.videoId) {
        throw new Error('Invalid HLS playback token purpose or claims');
    }
    return decoded;
};
