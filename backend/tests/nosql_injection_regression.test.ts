import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'nosql_test_jwt_secret_minimum_32_characters_long_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

await import('../src/config/db.js');
const { app } = await import('../src/app.js');
const { sanitizeInputs } = await import('../src/middlewares/securityMiddleware.js');
const { escapeRegex } = await import('../src/utils/sanitize.js');
const { Lead } = await import('../src/models/Lead.js');
const { getAllLeads } = await import('../src/controllers/leadController.js');
const { Doubt } = await import('../src/models/Doubt.js');
const { getDoubts } = await import('../src/controllers/doubtController.js');
const { TestSeries } = await import('../src/models/TestSeries.js');
const { Course } = await import('../src/models/Course.js');

const startEphemeralServer = async () => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
};

const makeMockRes = () => {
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

describe('NoSQL Injection & Database Query Safety Regression Suite', () => {
  it('Server-side Mongoose operator queries ($nin, $ne) cast cleanly and escapeRegex bounds ReDoS payloads', () => {
    const tsQuery = TestSeries.find({ status: { $nin: ['Draft', 'Scheduled'] } });
    const castTsFilter = tsQuery.cast(TestSeries);
    assert.deepEqual(castTsFilter.status, { $nin: ['Draft', 'Scheduled'] });

    const courseQuery = Course.find({ isPublished: { $ne: false } });
    const castCourseFilter = courseQuery.cast(Course);
    assert.deepEqual(castCourseFilter.isPublished, { $ne: false });

    const redos = '(a+)+$'.repeat(50);
    const escaped = escapeRegex(redos);
    assert.ok(escaped.length <= 240);
    assert.equal(/(?<!\\)[()+*$^]/.test(escaped), false);
    assert.equal(escaped.startsWith('\\(a\\+\\)\\+\\$'), true);
  });

  it('sanitizeInputs strips MongoDB $ operators, dotted keys, and prototype pollution keys recursively', () => {
    const req: any = {
      body: {
        email: { $ne: '' },
        nested: [{ $gt: 0 }, { 'profile.role': 'ADMIN', ok: 'yes' }],
        constructor: { prototype: { polluted: true } }
      },
      query: {
        status: { $regex: '.*' },
        'user.role': 'SUPER_ADMIN',
        search: 'calculus'
      },
      params: {
        id: '123'
      }
    };

    let nextCalled = false;
    sanitizeInputs(req, {} as any, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.deepEqual(req.body.email, {});
    assert.deepEqual(req.body.nested, [{}, { ok: 'yes' }]);
    assert.equal(Object.prototype.hasOwnProperty.call(req.body, 'constructor'), false);
    assert.deepEqual(req.query.status, {});
    assert.equal(req.query['user.role'], undefined);
    assert.equal(req.query.search, 'calculus');
  });

  it('HTTP Login rejects NoSQL operator injection payload with 400', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: { $ne: '' },
          password: { $ne: '' }
        })
      });
      assert.equal(res.status, 400);
    } finally {
      server.close();
    }
  });

  it('Controllers ignore non-string query filters (object/array injection) in getAllLeads and getDoubts', async () => {
    const origLeadFind = Lead.find;
    const origLeadCount = Lead.countDocuments;
    const origLeadAgg = Lead.aggregate;
    const origDoubtFind = Doubt.find;
    const origDoubtCount = Doubt.countDocuments;

    let capturedLeadFilter: any = null;
    let capturedDoubtFilter: any = null;

    (Lead as any).find = (f: any) => {
      capturedLeadFilter = f;
      return { sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [] }) }) }) };
    };
    (Lead as any).countDocuments = async () => 0;
    (Lead as any).aggregate = async () => [];

    (Doubt as any).find = (f: any) => {
      capturedDoubtFilter = f;
      return { sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [] }) }) }) };
    };
    (Doubt as any).countDocuments = async () => 0;

    try {
      const { res: r1, out: o1 } = makeMockRes();
      await getAllLeads(
        { query: { status: { $ne: 'NEW' }, priority: ['High', 'Low'], source: { $gt: '' } } } as any,
        r1
      );
      assert.equal(o1.statusCode, 200);
      assert.equal(capturedLeadFilter.status, undefined);
      assert.equal(capturedLeadFilter.priority, undefined);
      assert.equal(capturedLeadFilter.source, undefined);

      const { res: r2, out: o2 } = makeMockRes();
      await getDoubts(
        {
          user: { _id: 'adm1', role: 'ADMIN' },
          query: { status: { $ne: 'PENDING' }, subject: ['Math'], courseId: { $gt: '' } }
        } as any,
        r2
      );
      assert.equal(o2.statusCode, 200);
      assert.equal(capturedDoubtFilter.status, undefined);
      assert.equal(capturedDoubtFilter.subject, undefined);
      assert.equal(capturedDoubtFilter.courseId, undefined);
    } finally {
      (Lead as any).find = origLeadFind;
      (Lead as any).countDocuments = origLeadCount;
      (Lead as any).aggregate = origLeadAgg;
      (Doubt as any).find = origDoubtFind;
      (Doubt as any).countDocuments = origDoubtCount;
    }
  });
});
