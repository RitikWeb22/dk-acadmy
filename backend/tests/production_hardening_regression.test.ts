import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();

import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { User } from '../src/models/User.js';
import { Order } from '../src/models/Order.js';
import { TestSeries } from '../src/models/TestSeries.js';
import { TestSubmission } from '../src/models/TestSubmission.js';
import { LiveSession } from '../src/models/LiveSession.js';
import { Coupon } from '../src/models/Coupon.js';
import { Doubt } from '../src/models/Doubt.js';
import { verifyFirebaseIdToken } from '../src/utils/firebaseVerify.js';

describe('Production Hardening & Loophole Regression Suite', () => {
  let server: http.Server;
  let baseUrl: string;
  const JWT_SECRET = env.JWT_SECRET;
  const ts = Date.now();

  let studentUser: any;
  let studentToken: string;
  let adminUser: any;
  let adminToken: string;
  let delayedTest: any;
  let paidTest: any;
  let otherCourseOrder: any;
  let paidLiveSession: any;
  let testCoupon: any;
  let testDoubt: any;

  before(async () => {
    await connectDB();

    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    studentUser = await User.create({
      name: 'Hardening Student',
      email: `hardening-student-${ts}@test.local`,
      password: 'Password123!',
      role: 'STUDENT',
      enrolledCourses: []
    });

    studentToken = jwt.sign(
      { id: studentUser._id.toString(), role: 'STUDENT', email: studentUser.email },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );

    adminUser = await User.create({
      name: 'Hardening Admin',
      email: `hardening-admin-${ts}@test.local`,
      password: 'Password123!',
      role: 'ADMIN'
    });

    adminToken = jwt.sign(
      { id: adminUser._id.toString(), role: 'ADMIN', email: adminUser.email },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );

    delayedTest = await TestSeries.create({
      id: `ts-hardening-delayed-${ts}`,
      title: 'Hardening Delayed Solution Test',
      slug: `hardening-delayed-${ts}`,
      examType: 'JEE Main',
      format: 'Chapter Test',
      isFree: true,
      accessMode: 'free',
      solutionRelease: { enabled: true, releaseDelayHours: 24, pdfUrl: 'https://res.cloudinary.com/demo/sample.pdf' },
      questions: [
        {
          id: 'hq1',
          questionNumber: 1,
          subject: 'Mathematics',
          statement: 'Value of 2 + 2?',
          options: [
            { id: 'A', text: '4' },
            { id: 'B', text: '5' }
          ],
          correctAnswer: 'A',
          explanation: '2 + 2 equals 4',
          shortcutTrick: 'Direct addition',
          marks: 4,
          negativeMarks: 1
        }
      ]
    });

    paidTest = await TestSeries.create({
      id: `ts-hardening-paid-${ts}`,
      title: 'Hardening Paid Test',
      slug: `hardening-paid-${ts}`,
      examType: 'JEE Advanced',
      format: 'Full Mock',
      isFree: false,
      accessMode: 'paid',
      price: 1999,
      questions: [
        {
          id: 'pq1',
          questionNumber: 1,
          subject: 'Physics',
          statement: 'Unit of force?',
          options: [
            { id: 'A', text: 'Newton' },
            { id: 'B', text: 'Joule' }
          ],
          correctAnswer: 'A',
          marks: 4,
          negativeMarks: 1
        }
      ]
    });

    otherCourseOrder = await Order.create({
      orderId: `ord_other_${ts}`,
      paymentId: `pay_other_${ts}`,
      userId: studentUser._id,
      studentName: studentUser.name,
      studentEmail: studentUser.email,
      courseId: `unrelated-course-${ts}`,
      courseTitle: 'Unrelated Course',
      amount: 10,
      status: 'SUCCESS'
    });

    paidLiveSession = await LiveSession.create({
      roomId: `room-hardening-${ts}`,
      title: 'Paid Batch Live Class',
      topic: 'Integration Hardening',
      subject: 'Mathematics',
      teacherId: adminUser._id.toString(),
      batchId: `paid-batch-${ts}`,
      status: 'LIVE'
    });

    testCoupon = await Coupon.create({
      code: `HARDEN${String(ts).slice(-5)}`,
      discountType: 'percent',
      discountValue: 10,
      label: '10% Off',
      usageLimit: 5,
      usedCount: 0,
      isActive: true
    });

    testDoubt = await Doubt.create({
      courseId: `course-${ts}`,
      courseTitle: 'JEE Advanced Calculus Course',
      studentId: studentUser._id,
      studentName: 'Student Visible',
      studentEmail: 'private.student@test.local',
      studentPhone: '9876543210',
      question: 'How to solve definite integral?',
      status: 'PENDING'
    });
  });

  after(async () => {
    try {
      await User.deleteMany({ _id: { $in: [studentUser?._id, adminUser?._id].filter(Boolean) } });
      await TestSeries.deleteMany({ _id: { $in: [delayedTest?._id, paidTest?._id].filter(Boolean) } });
      await TestSubmission.deleteMany({ testId: delayedTest?.id });
      await Order.deleteMany({ _id: otherCourseOrder?._id });
      await LiveSession.deleteMany({ _id: paidLiveSession?._id });
      await Coupon.deleteMany({ _id: testCoupon?._id });
      await Doubt.deleteMany({ _id: testDoubt?._id });
      await disconnectDB();
    } catch {}
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('SSRF blocked on /api/v1/upload/view-pdf for internal/arbitrary hosts', async () => {
    const blockedUrls = [
      'http://127.0.0.1:5001/api/v1/health',
      'http://169.254.169.254/latest/meta-data/',
      'https://evil.example.com/payload.pdf',
      'http://res.cloudinary.com/demo/sample.pdf'
    ];
    for (const url of blockedUrls) {
      const res = await fetch(`${baseUrl}/api/v1/upload/view-pdf?url=${encodeURIComponent(url)}`);
      assert.equal(res.status, 400, `Expected 400 SSRF block for ${url}, got ${res.status}`);
    }
  });

  test('AI math formatter endpoints require staff authentication', async () => {
    for (const pathSuffix of ['/test-series/ai-format-math', '/dpp-pyqs/ai-format-math']) {
      const anonRes = await fetch(`${baseUrl}/api/v1${pathSuffix}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statement: 'x^2 + 1' })
      });
      assert.equal(anonRes.status, 401, `${pathSuffix} must reject unauthenticated caller with 401`);

      const stuRes = await fetch(`${baseUrl}/api/v1${pathSuffix}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${studentToken}`
        },
        body: JSON.stringify({ statement: 'x^2 + 1' })
      });
      assert.equal(stuRes.status, 403, `${pathSuffix} must reject student role with 403`);
    }
  });

  test('/auth/reset-password enforces 5-attempt OTP lockout', async () => {
    const targetUser = await User.create({
      name: 'OTP Lockout User',
      email: `otp-lock-${ts}@test.local`,
      password: 'OldPassword123!',
      role: 'STUDENT'
    });

    try {
      const forgotRes = await fetch(`${baseUrl}/api/v1/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.30.1.1' },
        body: JSON.stringify({ email: targetUser.email })
      });
      assert.equal(forgotRes.status, 200);

      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${baseUrl}/api/v1/auth/reset-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.30.2.${i + 1}` },
          body: JSON.stringify({
            email: targetUser.email,
            otp: '000000',
            newPassword: 'NewPassword123!'
          })
        });
        assert.equal(res.status, 400);
      }

      const lockedRes = await fetch(`${baseUrl}/api/v1/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.30.2.99' },
        body: JSON.stringify({
          email: targetUser.email,
          otp: '000000',
          newPassword: 'NewPassword123!'
        })
      });
      assert.equal(lockedRes.status, 429, '6th attempt against /reset-password must return 429 lockout');
    } finally {
      await User.deleteOne({ _id: targetUser._id });
    }
  });

  test('/coupons/validate rejects unauthenticated apply=true exhaustion', async () => {
    const res = await fetch(`${baseUrl}/api/v1/coupons/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: testCoupon.code,
        coursePrice: 5000,
        apply: true
      })
    });
    assert.equal(res.status, 401);
    const updatedCoupon = await Coupon.findById(testCoupon._id);
    assert.equal(updatedCoupon?.usedCount, 0, 'Unauthenticated apply=true must not increment usedCount');
  });

  test('/live/token prevents unauthenticated access and batchId spoofing on paid LiveSession', async () => {
    const anonRes = await fetch(`${baseUrl}/api/v1/live/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: paidLiveSession.roomId,
        role: 'student',
        batchId: 'public'
      })
    });
    assert.equal(anonRes.status, 401, 'Guest trying to spoof batchId=public on paid room must get 401');

    const unenrolledRes = await fetch(`${baseUrl}/api/v1/live/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({
        roomId: paidLiveSession.roomId,
        role: 'student',
        batchId: 'free-demo'
      })
    });
    assert.equal(unenrolledRes.status, 403, 'Unenrolled student spoofing batchId=free-demo must get 403');
  });

  test('TestSeries ?includeSolutions=true and /submit strip answers when solutionRelease is delayed', async () => {
    const getRes = await fetch(`${baseUrl}/api/v1/test-series/${delayedTest.id}?includeSolutions=true`, {
      headers: { Authorization: `Bearer ${studentToken}` }
    });
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as any;
    assert.equal(getBody.data.questions[0].correctAnswer, undefined, 'correctAnswer must be stripped');
    assert.equal(getBody.data.questions[0].explanation, undefined, 'explanation must be stripped');

    const subRes = await fetch(`${baseUrl}/api/v1/test-series/${delayedTest.id}/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({
        responses: { hq1: { selectedOption: 'A' } },
        timeSpentSeconds: 30
      })
    });
    assert.equal(subRes.status, 201);
    const subBody = (await subRes.json()) as any;
    assert.equal(subBody.data.solutionSchedule.isUnlocked, false);
    assert.equal(subBody.data.questions[0].correctAnswer, undefined, '/submit must not leak correctAnswer before unlock');
    assert.equal(subBody.data.questions[0].explanation, undefined, '/submit must not leak explanation before unlock');
  });

  test('/test-series/:id/submit rejects unpaid student and /unlock rejects unrelated order', async () => {
    const subRes = await fetch(`${baseUrl}/api/v1/test-series/${paidTest.id}/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({ responses: { pq1: { selectedOption: 'A' } } })
    });
    assert.equal(subRes.status, 403, 'Unpaid student must not submit paid test');

    const unlockRes = await fetch(`${baseUrl}/api/v1/test-series/${paidTest.id}/unlock`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({ paymentId: otherCourseOrder.paymentId })
    });
    assert.equal(unlockRes.status, 403, 'Order for unrelated course must not unlock paid test');
  });

  test('/doubts strips studentEmail and studentPhone for public callers and bounds pagination', async () => {
    const pubRes = await fetch(`${baseUrl}/api/v1/doubts?limit=0`);
    assert.equal(pubRes.status, 200);
    const pubBody = (await pubRes.json()) as any;
    assert.ok(Number.isFinite(pubBody.pagination.pages), 'pagination.pages must be finite when limit=0');
    const foundPub = pubBody.data.find((d: any) => String(d._id) === String(testDoubt._id));
    assert.ok(foundPub);
    assert.equal(foundPub.studentEmail, undefined, 'Public doubts response must strip studentEmail');
    assert.equal(foundPub.studentPhone, undefined, 'Public doubts response must strip studentPhone');

    const adminRes = await fetch(`${baseUrl}/api/v1/doubts`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminRes.status, 200);
    const adminBody = (await adminRes.json()) as any;
    const foundAdmin = adminBody.data.find((d: any) => String(d._id) === String(testDoubt._id));
    assert.equal(foundAdmin.studentEmail, 'private.student@test.local');
  });

  test('verifyFirebaseIdToken refuses unconfigured FIREBASE_PROJECT_ID instead of trusting unverified aud', async () => {
    const prevServer = process.env.FIREBASE_PROJECT_ID;
    const prevVite = process.env.VITE_FIREBASE_PROJECT_ID;
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.VITE_FIREBASE_PROJECT_ID;
    try {
      const fakeHeader = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fake-kid' })).toString('base64url');
      const fakePayload = Buffer.from(JSON.stringify({ aud: 'attacker-project', sub: '123' })).toString('base64url');
      await assert.rejects(
        () => verifyFirebaseIdToken(`${fakeHeader}.${fakePayload}.sig`),
        /FIREBASE_PROJECT_ID missing/i
      );
    } finally {
      if (prevServer !== undefined) process.env.FIREBASE_PROJECT_ID = prevServer;
      if (prevVite !== undefined) process.env.VITE_FIREBASE_PROJECT_ID = prevVite;
    }
  });
});
