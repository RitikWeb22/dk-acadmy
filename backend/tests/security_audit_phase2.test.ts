import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase2_test_jwt_secret_minimum_32_characters_long_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { app } = await import('../src/app.js');

const startEphemeralServer = async () => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
};

const signRoleToken = (role: string, id = 'test_mock_user_1') =>
  jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET!, { algorithm: 'HS256', expiresIn: '1h' });

describe('Phase 2 Security Hardening — Business Logic, Paywalls, Answer Keys & RBAC', () => {
  it('C-03: LMS HLS streaming rejects regular student login JWT and cross-video playback tokens', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      // 1. Standard login JWT (no purpose: 'hls_playback', no videoId)
      const loginJwt = signRoleToken('STUDENT');
      const res1 = await fetch(`${baseUrl}/api/v1/lms/stream/paid-video-123/master.m3u8?token=${encodeURIComponent(loginJwt)}`);
      assert.equal(res1.status, 403);

      // 2. Scoped playback token minted for video-A used against video-B
      const wrongVideoToken = jwt.sign(
        { purpose: 'hls_playback', studentId: 's1', videoId: 'free-video-A', sessionId: 'sess-1' },
        process.env.JWT_SECRET!,
        { algorithm: 'HS256', expiresIn: '15m' }
      );
      const res2 = await fetch(`${baseUrl}/api/v1/lms/stream/paid-video-B/master.m3u8?token=${encodeURIComponent(wrongVideoToken)}`);
      assert.equal(res2.status, 403);
    } finally {
      server.close();
    }
  });

  it('M-05: GET /api/v1/lms/videos/:id/status rejects unauthenticated and student callers', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const resAnon = await fetch(`${baseUrl}/api/v1/lms/videos/507f1f77bcf86cd799439011/status`);
      assert.equal(resAnon.status, 401);

      const resStudent = await fetch(`${baseUrl}/api/v1/lms/videos/507f1f77bcf86cd799439011/status`, {
        headers: { Authorization: `Bearer ${signRoleToken('STUDENT')}` }
      });
      assert.equal(resStudent.status, 403);
    } finally {
      server.close();
    }
  });

  it('H-13: POST /api/v1/reviews requires authentication (no unauthenticated auto-approved reviews)', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const res = await fetch(`${baseUrl}/api/v1/reviews`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ courseId: 'jee-2yr', rating: 5, content: 'Fake review' })
      });
      assert.equal(res.status, 401);
    } finally {
      server.close();
    }
  });

  it('H-14: Executive analytics and offer mutations reject TEACHER and COUNSELOR roles with 403', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const teacherToken = signRoleToken('TEACHER', 'mock_teacher_1');
      const counselorToken = signRoleToken('COUNSELOR', 'mock_counselor_1');

      const r1 = await fetch(`${baseUrl}/api/v1/analytics`, {
        headers: { Authorization: `Bearer ${teacherToken}` }
      });
      assert.equal(r1.status, 403);

      const r2 = await fetch(`${baseUrl}/api/v1/analytics`, {
        headers: { Authorization: `Bearer ${counselorToken}` }
      });
      assert.equal(r2.status, 403);

      const r3 = await fetch(`${baseUrl}/api/v1/offers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${teacherToken}` },
        body: JSON.stringify({ title: 'Unauthorized Discount' })
      });
      assert.equal(r3.status, 403);
    } finally {
      server.close();
    }
  });

  it('M-08: PUT /api/v1/doubts/:id/like requires authentication', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const res = await fetch(`${baseUrl}/api/v1/doubts/507f1f77bcf86cd799439011/like`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'spoofed_user' })
      });
      assert.equal(res.status, 401);
    } finally {
      server.close();
    }
  });

  it('C-04, C-05, C-06, C-07, C-08, C-09, C-10: Static verification of paywall, answer-key, LiveKit, Payment & Socket hardening', () => {
    const testCtrl = fs.readFileSync(path.resolve(process.cwd(), 'src', 'controllers', 'testSeriesController.ts'), 'utf8');
    assert.match(testCtrl, /status:\s*\{\s*\$nin:\s*\['Draft',\s*'Scheduled'\]\s*\}/);
    assert.match(testCtrl, /delete obj\.unlockedStudents/);
    assert.match(testCtrl, /delete raw\.unlockedStudents/);
    assert.match(testCtrl, /const allowSolutions = Boolean\(isAdmin \|\| studentHasUnlockedSubmission\)/);

    const dppCtrl = fs.readFileSync(path.resolve(process.cwd(), 'src', 'controllers', 'dppPyqController.ts'), 'utf8');
    assert.match(dppCtrl, /sanitizeDppDocForRequester/);
    assert.match(dppCtrl, /delete doc\.solutionPdfUrl/);

    const liveCtrl = fs.readFileSync(path.resolve(process.cwd(), 'src', 'controllers', 'liveController.ts'), 'utf8');
    assert.equal(liveCtrl.includes('User.findById(userId)'), false);

    const payCtrl = fs.readFileSync(path.resolve(process.cwd(), 'src', 'controllers', 'paymentController.ts'), 'utf8');
    assert.equal(payCtrl.includes('else if (studentEmail)'), false);
    assert.match(payCtrl, /isApplicableToCourse/);

    const socketSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'sockets', 'socket.ts'), 'utf8');
    assert.match(socketSrc, /toPublicContentMeta/);
    assert.match(socketSrc, /isPubliclyPublished/);
    assert.equal(socketSrc.includes('.vercel.app'), false);
  });
});
