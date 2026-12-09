import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { env } from '../config/env.js';

export const JWT_ISSUER = 'dk-academy-api';
export const JWT_AUDIENCE = 'dk-academy-client';
export const ALLOWED_JWT_ALGORITHMS: ('HS256')[] = ['HS256'];

export type TokenPurpose = 'access_session' | 'refresh_session' | 'hls_playback';

export interface AccessTokenPayload {
  id: string;
  role: string;
  tv: number;
  purpose: 'access_session';
  jti: string;
  iat?: number;
  exp?: number;
  iss?: string;
  aud?: string;
}

export interface RefreshTokenPayload {
  id: string;
  role: string;
  tv: number;
  purpose: 'refresh_session';
  jti: string;
  iat?: number;
  exp?: number;
  iss?: string;
  aud?: string;
}

export interface HlsPlaybackTokenPayload {
  purpose: 'hls_playback';
  studentId: string;
  email?: string;
  courseId: string;
  lectureId: string;
  videoId: string;
  sessionId: string;
  iat?: number;
  exp?: number;
}

const getAccessSigningKey = (): string => env.JWT_SECRET;

const getRefreshSigningKey = (): string =>
  crypto.createHmac('sha256', env.JWT_SECRET).update('dk-academy:refresh:v1').digest('hex');

const getHlsSigningKey = (): string =>
  crypto.createHmac('sha256', env.JWT_SECRET).update('dk-academy:hls:v1').digest('hex');

export const signAccessToken = (id: string, role: string, tokenVersion = 0): string => {
  return jwt.sign(
    {
      id,
      role,
      tv: tokenVersion,
      purpose: 'access_session',
      jti: uuidv4()
    },
    getAccessSigningKey(),
    {
      algorithm: 'HS256',
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      expiresIn: '1d'
    }
  );
};

export const verifyAccessToken = (token: string): AccessTokenPayload => {
  const decoded = jwt.verify(token, getAccessSigningKey(), {
    algorithms: ALLOWED_JWT_ALGORITHMS,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE
  }) as AccessTokenPayload;

  if (!decoded || decoded.purpose !== 'access_session' || !decoded.id) {
    throw new Error('Invalid access token purpose or subject');
  }
  return decoded;
};

export const signRefreshToken = (id: string, role: string, tokenVersion = 0): { token: string; jti: string } => {
  const jti = uuidv4();
  const token = jwt.sign(
    {
      id,
      role,
      tv: tokenVersion,
      purpose: 'refresh_session',
      jti
    },
    getRefreshSigningKey(),
    {
      algorithm: 'HS256',
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      expiresIn: '7d'
    }
  );
  return { token, jti };
};

export const verifyRefreshToken = (token: string): RefreshTokenPayload => {
  const decoded = jwt.verify(token, getRefreshSigningKey(), {
    algorithms: ALLOWED_JWT_ALGORITHMS,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE
  }) as RefreshTokenPayload;

  if (!decoded || decoded.purpose !== 'refresh_session' || !decoded.id || !decoded.jti) {
    throw new Error('Invalid refresh token purpose or claims');
  }
  return decoded;
};

export const signHlsPlaybackToken = (
  payload: Omit<HlsPlaybackTokenPayload, 'purpose' | 'iat' | 'exp'>
): string => {
  return jwt.sign(
    {
      ...payload,
      purpose: 'hls_playback'
    },
    getHlsSigningKey(),
    {
      algorithm: 'HS256',
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      expiresIn: '15m'
    }
  );
};

export const verifyHlsPlaybackToken = (token: string): HlsPlaybackTokenPayload => {
  const decoded = jwt.verify(token, getHlsSigningKey(), {
    algorithms: ALLOWED_JWT_ALGORITHMS,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE
  }) as HlsPlaybackTokenPayload;

  if (!decoded || decoded.purpose !== 'hls_playback' || !decoded.sessionId || !decoded.videoId) {
    throw new Error('Invalid HLS playback token purpose or claims');
  }
  return decoded;
};
