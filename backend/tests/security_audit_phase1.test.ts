import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import jwt from 'jsonwebtoken';

// Ensure test environment before importing app/models
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase1_test_jwt_secret_minimum_32_characters_long_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { app } = await import('../src/app.js');
const { User } = await import('../src/models/User.js');
const { PhoneOtp } = await import('../src/models/PhoneOtp.js');

const startEphemeralServer = async () => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
};

describe('Phase 1 Security Hardening — Secrets, Auth, Session Revocation & RBAC', () => {
  it('C-01: cleanCourses.cjs has no hardcoded MongoDB Atlas credentials', () => {
    const filePath = path.resolve(process.cwd(), 'scripts', 'cleanCourses.cjs');
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(/mongodb\+srv:\/\/[^'"`\s]+:[^'"`\s]+@/i.test(content), false);
    assert.match(content, /process\.env\.MONGO_URI/);
  });

  it('C-02: seedDB.ts has no hardcoded weak default passwords', () => {
    const filePath = path.resolve(process.cwd(), 'src', 'config', 'seedDB.ts');
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(content.includes('ritik@123'), false);
    assert.equal(content.includes('admin123'), false);
    assert.equal(content.includes('teacher123'), false);
  });

  it('H-01 & L-06: User and PhoneOtp schemas protect sensitive fields with select:false and toJSON transform', () => {
    assert.equal((User.schema.path('password') as any).options.select, false);
    assert.equal((User.schema.path('tokenVersion') as any).options.select, false);
    assert.equal((User.schema.path('passwordChangedAt') as any).options.select, false);
    assert.equal((User.schema.path('googleId') as any).options.select, false);
    assert.equal((User.schema.path('failedLoginAttempts') as any).options.select, false);
    assert.equal((User.schema.path('lockUntil') as any).options.select, false);
    assert.equal((PhoneOtp.schema.path('otpHash') as any).options.select, false);
    assert.equal((PhoneOtp.schema.path('attempts') as any).options.max, 10);

    const mockUser = new User({
      name: 'Test Aspirant',
      email: 'aspirant-test@example.com',
      password: 'StrongPassword123!',
      tokenVersion: 2,
      passwordChangedAt: new Date(),
      resetPasswordOtp: 'hashed_otp'
    });
    const serialized = mockUser.toJSON() as any;
    assert.equal(serialized.password, undefined);
    assert.equal(serialized.tokenVersion, undefined);
    assert.equal(serialized.passwordChangedAt, undefined);
    assert.equal(serialized.resetPasswordOtp, undefined);
  });

  it('H-02: protect middleware rejects JWT supplied via URL query string (?token=...)', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const token = jwt.sign(
        { id: '507f1f77bcf86cd799439011', role: 'STUDENT', tv: 0 },
        process.env.JWT_SECRET!,
        { algorithm: 'HS256', expiresIn: '1h' }
      );
      const res = await fetch(`${baseUrl}/api/v1/auth/me?token=${encodeURIComponent(token)}`);
      assert.equal(res.status, 401);
    } finally {
      server.close();
    }
  });

  it('H-01: protect middleware accepts HttpOnly Cookie token and ignores __proto__ cookie keys', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const token = jwt.sign(
        { id: '507f1f77bcf86cd799439011', role: 'STUDENT', tv: 0 },
        process.env.JWT_SECRET!,
        { algorithm: 'HS256', expiresIn: '1h' }
      );
      const res = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: {
          Cookie: `__proto__=polluted; token=${token}`
        }
      });
      assert.equal(res.status, 200);
      assert.equal(({} as any).polluted, undefined);
    } finally {
      server.close();
    }
  });

  it('H-04: updateStudentByAdmin enforces student.role === STUDENT check in controller', () => {
    const filePath = path.resolve(process.cwd(), 'src', 'controllers', 'authController.ts');
    const content = fs.readFileSync(filePath, 'utf8');
    assert.match(content, /if\s*\(\s*student\.role\s*!==\s*'STUDENT'\s*\)/);
  });

  it('H-05 & H-06: Google OAuth verifies accessToken audience and Firebase enforces auth_time freshness', () => {
    const authCtrl = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'controllers', 'authController.ts'),
      'utf8'
    );
    assert.match(authCtrl, /oauth2\.googleapis\.com\/tokeninfo\?access_token=/);
    assert.match(authCtrl, /verifyFirebaseIdToken\(firebaseToken,\s*\{\s*maxAuthAgeSeconds:\s*900\s*\}\)/);
    assert.match(authCtrl, /if\s*\(\s*user\.role\s*!==\s*'STUDENT'\s*&&\s*\(!user\.googleId/);
  });

  it('M-02: Per-identifier OTP rate limiter is mounted on recovery routes', () => {
    const authRoutes = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'routes', 'authRoutes.ts'),
      'utf8'
    );
    assert.match(authRoutes, /otpIdentifierLimiter/);
    assert.match(authRoutes, /router\.post\('\/logout',\s*optionalProtect,\s*logout\)/);
  });
});
