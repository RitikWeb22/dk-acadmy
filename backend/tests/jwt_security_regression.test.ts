import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'jwt_sec_test_jwt_secret_minimum_32_characters_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { app } = await import('../src/app.js');
const {
  JWT_ISSUER,
  JWT_AUDIENCE,
  signAccessToken,
  verifyAccessToken,
  signRefreshToken,
  verifyRefreshToken,
  signHlsPlaybackToken,
  verifyHlsPlaybackToken,
} = await import('../src/utils/jwt.js');

const startEphemeralServer = async () => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
};

describe('JWT Verification, Algorithm Allowlist, Purpose Binding & Refresh Rotation Suite', () => {
  it('Rejects unsigned alg:none and non-HS256 tokens at both verifier and API layer', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        id: 'attacker_1',
        role: 'SUPER_ADMIN',
        tv: 0,
        purpose: 'access_session',
        iss: JWT_ISSUER,
        aud: JWT_AUDIENCE,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    ).toString('base64url');
    const algNoneToken = `${header}.${payload}.`;

    assert.throws(() => verifyAccessToken(algNoneToken));

    const hs512Token = jwt.sign(
      { id: 'attacker_2', role: 'ADMIN', tv: 0, purpose: 'access_session' },
      process.env.JWT_SECRET!,
      { algorithm: 'HS512', issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: '1h' }
    );
    assert.throws(() => verifyAccessToken(hs512Token));

    const { server, baseUrl } = await startEphemeralServer();
    try {
      const resNone = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${algNoneToken}` },
      });
      assert.equal(resNone.status, 401);

      const resHs512 = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${hs512Token}` },
      });
      assert.equal(resHs512.status, 401);
    } finally {
      server.close();
    }
  });

  it('Rejects tokens with wrong issuer, wrong audience, or missing claims', () => {
    const wrongIssuer = jwt.sign(
      { id: 'u1', role: 'STUDENT', tv: 0, purpose: 'access_session' },
      process.env.JWT_SECRET!,
      { algorithm: 'HS256', issuer: 'evil-issuer', audience: JWT_AUDIENCE, expiresIn: '1h' }
    );
    assert.throws(() => verifyAccessToken(wrongIssuer));

    const wrongAudience = jwt.sign(
      { id: 'u1', role: 'STUDENT', tv: 0, purpose: 'access_session' },
      process.env.JWT_SECRET!,
      { algorithm: 'HS256', issuer: JWT_ISSUER, audience: 'evil-client', expiresIn: '1h' }
    );
    assert.throws(() => verifyAccessToken(wrongAudience));

    const missingClaims = jwt.sign(
      { id: 'u1', role: 'STUDENT', tv: 0, purpose: 'access_session' },
      process.env.JWT_SECRET!,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    assert.throws(() => verifyAccessToken(missingClaims));
  });

  it('Enforces domain-separated signing keys and strict token purpose binding', async () => {
    const accessToken = signAccessToken('student_jwt_1', 'STUDENT', 0);
    const { token: refreshToken } = signRefreshToken('student_jwt_1', 'STUDENT', 0);
    const hlsToken = signHlsPlaybackToken({
      studentId: 'student_jwt_1',
      courseId: 'c1',
      lectureId: 'l1',
      videoId: 'v1',
      sessionId: 'sess_1',
    });

    // Cross-purpose verification must throw
    assert.throws(() => verifyAccessToken(refreshToken));
    assert.throws(() => verifyAccessToken(hlsToken));
    assert.throws(() => verifyRefreshToken(accessToken));
    assert.throws(() => verifyRefreshToken(hlsToken));
    assert.throws(() => verifyHlsPlaybackToken(accessToken));
    assert.throws(() => verifyHlsPlaybackToken(refreshToken));

    // HTTP protect() rejects refreshToken and hlsToken
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const resRefreshAsAccess = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${refreshToken}` },
      });
      assert.equal(resRefreshAsAccess.status, 401);

      const resHlsAsAccess = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${hlsToken}` },
      });
      assert.equal(resHlsAsAccess.status, 401);
    } finally {
      server.close();
    }
  });

  it('Rotates refresh tokens on POST /api/v1/auth/refresh and revokes session on replay', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const { token: refresh1 } = signRefreshToken('rotate_user_1', 'STUDENT', 0);

      // 1. Valid refresh succeeds and sets new rotated cookies
      const res1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          Cookie: `refreshToken=${encodeURIComponent(refresh1)}`,
        },
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as any;
      assert.equal(body1.success, true);
      assert.ok(body1.data?.token);
      assert.ok(verifyAccessToken(body1.data.token).id === 'rotate_user_1');

      const setCookies = res1.headers.getSetCookie();
      const refreshCookieHeader = setCookies.find((c) => c.startsWith('refreshToken='));
      assert.ok(refreshCookieHeader, 'Rotated refreshToken cookie should be issued');
      const refresh2 = decodeURIComponent(refreshCookieHeader.split(';')[0].split('=')[1]);
      assert.notEqual(refresh2, refresh1);

      // 2. Replaying refresh1 detects reuse, clears cookies, and revokes tokenVersion floor
      const resReplay = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          Cookie: `refreshToken=${encodeURIComponent(refresh1)}`,
        },
      });
      assert.equal(resReplay.status, 401);
      const replayBody = (await resReplay.json()) as any;
      assert.match(String(replayBody.message || ''), /reuse detected/i);

      // 3. Previously rotated refresh2 (tv=0) is now also revoked by reuse detection
      const resAfterRevoke = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          Cookie: `refreshToken=${encodeURIComponent(refresh2)}`,
        },
      });
      assert.equal(resAfterRevoke.status, 401);
    } finally {
      server.close();
    }
  });
});
