import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'access_control_test_jwt_secret_minimum_32_chars_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { app } = await import('../src/app.js');
const { authorize } = await import('../src/middlewares/authMiddleware.js');
const { User } = await import('../src/models/User.js');
const { createStaffByAdmin, updateStaffByAdmin } = await import('../src/controllers/authController.js');
const { signAccessToken } = await import('../src/utils/jwt.js');

const startEphemeralServer = async () => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
};

const signRoleToken = (role: string, id = 'test_user_rbac') =>
  signAccessToken(id, role, 0);

describe('Broken Access Control & Deny-by-Default Regression Suite', () => {
  it('Deny-by-default: unauthenticated requests to protected and unlisted API routes return 401', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const protectedEndpoints: Array<{ method: string; path: string; body?: unknown }> = [
        { method: 'GET', path: '/api/v1/auth/me' },
        { method: 'GET', path: '/api/v1/auth/students' },
        { method: 'GET', path: '/api/v1/auth/staff' },
        { method: 'GET', path: '/api/v1/analytics' },
        { method: 'GET', path: '/api/v1/leads' },
        { method: 'GET', path: '/api/v1/payment/my-orders' },
        { method: 'GET', path: '/api/v1/payment/orders' },
        { method: 'GET', path: '/api/v1/coupons' },
        { method: 'POST', path: '/api/v1/offers', body: { title: 'Test' } },
        { method: 'GET', path: '/api/v1/lms/videos' },
        { method: 'GET', path: '/api/v1/doubts' },
        { method: 'POST', path: '/api/v1/doubts', body: { courseId: 'c1', question: 'Test question?' } },
        { method: 'GET', path: '/api/v1/live/sessions' },
        { method: 'GET', path: '/api/v1/live/sessions/dk-test-room' },
        { method: 'POST', path: '/api/v1/live/sessions', body: { roomId: 'r1', title: 'Live' } },
        { method: 'GET', path: '/api/v1/system/gemini-config' },
        { method: 'GET', path: '/api/v1/health/metrics' },
        { method: 'GET', path: '/api/v1/health/admin-metrics' },
        { method: 'GET', path: '/api/v1/unlisted-internal-endpoint' }
      ];

      for (const ep of protectedEndpoints) {
        const res = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
          body: ep.body ? JSON.stringify(ep.body) : undefined
        });
        assert.equal(res.status, 401, `Expected 401 for ${ep.method} ${ep.path}, got ${res.status}`);
      }

      // Public health probes remain accessible
      const healthRes = await fetch(`${baseUrl}/api/v1/health`);
      assert.equal(healthRes.status, 200);
      const livenessRes = await fetch(`${baseUrl}/api/v1/health/liveness`);
      assert.equal(livenessRes.status, 200);
    } finally {
      server.close();
    }
  });

  it('Auth bypass prevention: ALLOW_DEV_ADMIN_BYPASS + x-admin-request header cannot bypass protect()', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevBypass = process.env.ALLOW_DEV_ADMIN_BYPASS;
    process.env.ALLOW_DEV_ADMIN_BYPASS = 'true';

    const { server, baseUrl } = await startEphemeralServer();
    try {
      const res = await fetch(`${baseUrl}/api/v1/analytics`, {
        headers: { 'x-admin-request': 'true' }
      });
      assert.equal(res.status, 401);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevBypass === undefined) delete process.env.ALLOW_DEV_ADMIN_BYPASS;
      else process.env.ALLOW_DEV_ADMIN_BYPASS = prevBypass;
      server.close();
    }
  });

  it('RBAC enforcement: STUDENT role is rejected with 403 on all admin & staff endpoints', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    const studentToken = signRoleToken('STUDENT', 'student_123');
    try {
      const staffOnlyEndpoints: Array<{ method: string; path: string; body?: unknown }> = [
        { method: 'GET', path: '/api/v1/analytics' },
        { method: 'GET', path: '/api/v1/leads' },
        { method: 'GET', path: '/api/v1/auth/students' },
        { method: 'GET', path: '/api/v1/auth/staff' },
        { method: 'GET', path: '/api/v1/payment/orders' },
        { method: 'POST', path: '/api/v1/payment/admin-invoice', body: { studentName: 'A', amount: 100 } },
        { method: 'GET', path: '/api/v1/coupons' },
        { method: 'POST', path: '/api/v1/offers', body: { title: 'Free' } },
        { method: 'POST', path: '/api/v1/courses', body: { title: 'New Course', price: 100 } },
        { method: 'POST', path: '/api/v1/test-series', body: { title: 'New Test' } },
        { method: 'POST', path: '/api/v1/dpp-pyq', body: { title: 'New DPP' } },
        { method: 'POST', path: '/api/v1/free-lectures', body: { title: 'New Lec' } },
        { method: 'POST', path: '/api/v1/cms/navbar', body: { data: [] } },
        { method: 'GET', path: '/api/v1/lms/videos' },
        { method: 'POST', path: '/api/v1/live/sessions', body: { roomId: 'r1', title: 'Live' } },
        { method: 'GET', path: '/api/v1/system/gemini-config' },
        { method: 'GET', path: '/api/v1/health/metrics' },
        { method: 'GET', path: '/api/v1/health/admin-metrics' }
      ];

      for (const ep of staffOnlyEndpoints) {
        const res = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: {
            Authorization: `Bearer ${studentToken}`,
            ...(ep.body ? { 'Content-Type': 'application/json' } : {})
          },
          body: ep.body ? JSON.stringify(ep.body) : undefined
        });
        assert.equal(res.status, 403, `Expected 403 for STUDENT on ${ep.method} ${ep.path}, got ${res.status}`);
      }
    } finally {
      server.close();
    }
  });

  it('Privilege escalation prevention: TEACHER and ADMIN cannot access higher-privilege routes', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    const teacherToken = signRoleToken('TEACHER', 'teacher_123');
    const adminToken = signRoleToken('ADMIN', 'admin_123');
    try {
      // TEACHER rejected on ADMIN / SUPER_ADMIN routes
      const teacherForbidden: Array<{ method: string; path: string; body?: unknown }> = [
        { method: 'GET', path: '/api/v1/analytics' },
        { method: 'GET', path: '/api/v1/payment/orders' },
        { method: 'GET', path: '/api/v1/system/gemini-config' },
        { method: 'POST', path: '/api/v1/auth/staff', body: { name: 'X', email: 'x@test.com' } },
        { method: 'DELETE', path: '/api/v1/auth/users/507f1f77bcf86cd799439011' },
        { method: 'GET', path: '/api/v1/health/admin-metrics' }
      ];

      for (const ep of teacherForbidden) {
        const res = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: {
            Authorization: `Bearer ${teacherToken}`,
            ...(ep.body ? { 'Content-Type': 'application/json' } : {})
          },
          body: ep.body ? JSON.stringify(ep.body) : undefined
        });
        assert.equal(res.status, 403, `Expected 403 for TEACHER on ${ep.method} ${ep.path}, got ${res.status}`);
      }

      // ADMIN rejected on SUPER_ADMIN-only routes
      const adminForbidden: Array<{ method: string; path: string }> = [
        { method: 'PUT', path: '/api/v1/auth/staff/507f1f77bcf86cd799439011/unlock' },
        { method: 'DELETE', path: '/api/v1/payment/orders/507f1f77bcf86cd799439011' },
        { method: 'POST', path: '/api/v1/payment/orders-purge-demo' }
      ];

      for (const ep of adminForbidden) {
        const res = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: { Authorization: `Bearer ${adminToken}` }
        });
        assert.equal(res.status, 403, `Expected 403 for ADMIN on ${ep.method} ${ep.path}, got ${res.status}`);
      }
    } finally {
      server.close();
    }
  });

  it('CMS & LiveKit token access control: non-public CMS keys and teacher LiveKit tokens are restricted', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    const studentToken = signRoleToken('STUDENT', 'student_123');
    try {
      // Non-public CMS key rejected for unauthenticated (401) and student (403)
      const unauthCms = await fetch(`${baseUrl}/api/v1/cms/deleted_test_series_ids`);
      assert.equal(unauthCms.status, 401);

      const studentCms = await fetch(`${baseUrl}/api/v1/cms/deleted_test_series_ids`, {
        headers: { Authorization: `Bearer ${studentToken}` }
      });
      assert.equal(studentCms.status, 403);

      // Teacher LiveKit token rejected for unauthenticated and student
      const unauthToken = await fetch(`${baseUrl}/api/v1/live/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'room-1', role: 'teacher' })
      });
      assert.equal(unauthToken.status, 403);

      const studentLiveToken = await fetch(`${baseUrl}/api/v1/live/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${studentToken}`
        },
        body: JSON.stringify({ roomId: 'room-1', role: 'teacher' })
      });
      assert.equal(studentLiveToken.status, 403);
    } finally {
      server.close();
    }
  });

  it('authorize() fails closed with 401 when req.user is missing and 403 when roles list is empty', () => {
    const makeRes = () => {
      const out = { statusCode: 0, body: null as any };
      const res: any = {
        status(code: number) {
          out.statusCode = code;
          return res;
        },
        json(payload: any) {
          out.body = payload;
          return res;
        }
      };
      return { res, out };
    };

    const mw = authorize();
    let nextCalled = false;

    const { res: res1, out: out1 } = makeRes();
    mw({} as any, res1, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(out1.statusCode, 401);

    const { res: res2, out: out2 } = makeRes();
    mw({ user: { role: 'SUPER_ADMIN' } } as any, res2, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(out2.statusCode, 403);
  });

  it('Frontend admin & teacher portals use AdminProtectedRoute (via RoleBasedRoute) and have catch-all fallback', () => {
    const appRouteSrc = fs.readFileSync(
      path.resolve(process.cwd(), '..', 'frontend', 'src', 'app', 'routes', 'AppRoute.tsx'),
      'utf8'
    );
    const roleBasedSrc = fs.readFileSync(
      path.resolve(process.cwd(), '..', 'frontend', 'src', 'app', 'routes', 'RoleBasedRoute.tsx'),
      'utf8'
    );
    assert.match(appRouteSrc, /<RoleBasedRoute allowedRoles=/);
    assert.match(roleBasedSrc, /<AdminProtectedRoute allowedRoles=\{allowedRoles\}>/);
    assert.match(appRouteSrc, /<Route path="\*" element=\{<Navigate to="\/admin" replace \/>\} \/>/);
  });

  it('Confidential secret hygiene: Gemini API key is never stored in browser localStorage, sent in headers, or previewed', () => {
    const apiClientSrc = fs.readFileSync(
      path.resolve(process.cwd(), '..', 'frontend', 'src', 'services', 'apiClient.ts'),
      'utf8'
    );
    assert.equal(apiClientSrc.includes('x-gemini-api-key'), false);
    assert.equal(apiClientSrc.includes("localStorage.getItem('dk_gemini_api_key')"), false);

    const modalSrc = fs.readFileSync(
      path.resolve(process.cwd(), '..', 'frontend', 'src', 'components', 'common', 'GeminiApiKeyModal', 'GeminiApiKeyModal.tsx'),
      'utf8'
    );
    assert.equal(modalSrc.includes("localStorage.setItem('dk_gemini_api_key'"), false);
    assert.equal(modalSrc.includes('res.previewKey'), false);

    const aiCtrlSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'controllers', 'aiFormatController.ts'),
      'utf8'
    );
    assert.equal(aiCtrlSrc.includes('previewKey'), false);
    assert.equal(aiCtrlSrc.includes("req.headers['x-gemini-api-key']"), false);
  });

  it('Privilege escalation prevention: register, profile, and admin student routes reject privileged fields (400)', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    const studentToken = signRoleToken('STUDENT', 'student_pe_1');
    const adminToken = signRoleToken('ADMIN', 'admin_pe_1');
    try {
      // 1. Register with role='SUPER_ADMIN' -> 400
      const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Attacker',
          email: 'attacker@example.com',
          password: 'password123',
          role: 'SUPER_ADMIN'
        })
      });
      assert.equal(regRes.status, 400);

      // 2. Profile update with role / enrolledCourses / tokenVersion -> 400
      for (const badBody of [
        { role: 'SUPER_ADMIN' },
        { enrolledCourses: ['all-access'] },
        { tokenVersion: 99 },
        { isSuspended: false }
      ]) {
        const profRes = await fetch(`${baseUrl}/api/v1/auth/profile`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${studentToken}`
          },
          body: JSON.stringify(badBody)
        });
        assert.equal(profRes.status, 400, `Expected 400 on /auth/profile for ${JSON.stringify(badBody)}`);
      }

      // 3. Admin student create/update with role or enrolledCourses -> 400
      const createStdRes = await fetch(`${baseUrl}/api/v1/auth/students`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`
        },
        body: JSON.stringify({
          name: 'Student X',
          email: 'stdx@example.com',
          role: 'SUPER_ADMIN'
        })
      });
      assert.equal(createStdRes.status, 400);

      const updateStdRes = await fetch(`${baseUrl}/api/v1/auth/students/507f1f77bcf86cd799439011`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`
        },
        body: JSON.stringify({ role: 'ADMIN' })
      });
      assert.equal(updateStdRes.status, 400);
    } finally {
      server.close();
    }
  });

  it('Role management RBAC: ADMIN cannot create/promote ADMIN or SUPER_ADMIN, invalid roles rejected, role change bumps tokenVersion', async () => {
    const origUserFindOne = User.findOne;
    const origUserFindById = User.findById;

    const makeRes = () => {
      const out = { statusCode: 200, body: null as any };
      const res: any = {
        status(code: number) {
          out.statusCode = code;
          return res;
        },
        json(payload: any) {
          out.body = payload;
          return res;
        }
      };
      return { res, out };
    };

    try {
      (User as any).findOne = async () => null;

      // 1. ADMIN cannot create ADMIN or SUPER_ADMIN (403)
      const { res: r1, out: o1 } = makeRes();
      await createStaffByAdmin(
        {
          user: { _id: 'adm1', role: 'ADMIN' },
          body: { name: 'New Admin', email: 'na@dk.com', role: 'SUPER_ADMIN' }
        } as any,
        r1
      );
      assert.equal(o1.statusCode, 403);

      // 2. Unknown role rejected with 400 (no silent fallback)
      const { res: r2, out: o2 } = makeRes();
      await createStaffByAdmin(
        {
          user: { _id: 'sa1', role: 'SUPER_ADMIN' },
          body: { name: 'Bad Role', email: 'br@dk.com', role: 'ROOT_GOD' }
        } as any,
        r2
      );
      assert.equal(o2.statusCode, 400);

      // 3. ADMIN cannot promote TEACHER to ADMIN (403)
      (User as any).findById = () => ({
        select: async () => ({
          _id: 't1',
          role: 'TEACHER',
          tokenVersion: 0,
          save: async () => {},
          toObject: () => ({ _id: 't1', role: 'TEACHER' })
        })
      });
      const { res: r3, out: o3 } = makeRes();
      await updateStaffByAdmin(
        {
          user: { _id: 'adm1', role: 'ADMIN' },
          params: { id: '507f1f77bcf86cd799439022' },
          body: { role: 'ADMIN' }
        } as any,
        r3
      );
      assert.equal(o3.statusCode, 403);

      // 4. SUPER_ADMIN promoting TEACHER -> CMS_MANAGER increments tokenVersion
      const teacherDoc = {
        _id: '507f1f77bcf86cd799439022',
        role: 'TEACHER',
        tokenVersion: 2,
        save: async () => {},
        toObject: () => ({ _id: '507f1f77bcf86cd799439022', role: teacherDoc.role })
      };
      (User as any).findById = () => ({ select: async () => teacherDoc });
      const { res: r4, out: o4 } = makeRes();
      await updateStaffByAdmin(
        {
          user: { _id: 'sa1', role: 'SUPER_ADMIN' },
          params: { id: '507f1f77bcf86cd799439022' },
          body: { role: 'CMS_MANAGER' }
        } as any,
        r4
      );
      assert.equal(o4.statusCode, 200);
      assert.equal(teacherDoc.role, 'CMS_MANAGER');
      assert.equal(teacherDoc.tokenVersion, 3);
    } finally {
      (User as any).findOne = origUserFindOne;
      (User as any).findById = origUserFindById;
    }
  });
});
