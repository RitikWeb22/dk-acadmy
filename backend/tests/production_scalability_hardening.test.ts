import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { validate } from '../src/middlewares/validateMiddleware.js';
import { TestSubmission } from '../src/models/TestSubmission.js';
import { TestSeries } from '../src/models/TestSeries.js';
import { LiveSession } from '../src/models/LiveSession.js';
import { PlaybackSession } from '../src/models/PlaybackSession.js';
import { Video } from '../src/models/Video.js';
import { PdfImportHistory } from '../src/models/PdfImportHistory.js';
import { sendWhatsAppOtp } from '../src/services/whatsappService.js';

describe('Production Scalability & Reliability Hardening Regression Suite', () => {
  it('1. Express 5 validate({ query }) does not crash on read-only req.query getter', async () => {
    const schema = z.object({
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20)
    });

    // Simulate Express 5 IncomingMessage prototype where req.query is a read-only getter
    const proto = {};
    Object.defineProperty(proto, 'query', {
      get() {
        return { page: '2', limit: '50' };
      },
      enumerable: true,
      configurable: true
    });
    const req: any = Object.create(proto);
    req.body = {};
    req.params = {};

    let nextErr: any = null;
    await validate({ query: schema })(req, {} as any, (err?: any) => {
      nextErr = err;
    });

    assert.equal(nextErr, undefined, 'validate({ query }) must not throw TypeError on Express 5 getter');
    assert.equal(req.query.page, 2);
    assert.equal(req.query.limit, 50);
  });

  it('2. TestSubmission schema defines corrected leaderboard index on score (not totalScore) and server timer fields', () => {
    const indexes = TestSubmission.schema.indexes();
    const hasCorrectedLeaderboardIndex = indexes.some(
      ([fields]) =>
        fields.testId === 1 &&
        fields.status === 1 &&
        fields.score === -1 &&
        fields.timeSpentSeconds === 1
    );
    const hasBrokenTotalScoreIndex = indexes.some(([fields]) => 'totalScore' in fields);

    assert.equal(hasCorrectedLeaderboardIndex, true, 'Must index { testId: 1, status: 1, score: -1, timeSpentSeconds: 1 }');
    assert.equal(hasBrokenTotalScoreIndex, false, 'Must not index non-existent totalScore field');
    assert.ok(TestSubmission.schema.path('startedAt'), 'startedAt field must exist for server timer authority');
    assert.ok(TestSubmission.schema.path('expiresAt'), 'expiresAt field must exist for server timer authority');
  });

  it('3. Verified compound indexes exist on TestSeries, LiveSession, PlaybackSession, Video, and PdfImportHistory', () => {
    const tsIndexes = TestSeries.schema.indexes();
    assert.equal(
      tsIndexes.some(([f]) => f.status === 1 && f['schedule.startWindow'] === 1),
      true,
      'TestSeries must index { status: 1, schedule.startWindow: 1 }'
    );

    const lsIndexes = LiveSession.schema.indexes();
    assert.equal(
      lsIndexes.some(([f]) => f.status === 1 && f.startedAt === -1),
      true,
      'LiveSession must index { status: 1, startedAt: -1 }'
    );

    const psIndexes = PlaybackSession.schema.indexes();
    assert.equal(
      psIndexes.some(([f]) => f.studentId === 1 && f.isActive === 1 && f.revoked === 1),
      true,
      'PlaybackSession must index { studentId: 1, isActive: 1, revoked: 1 }'
    );

    const vIndexes = Video.schema.indexes();
    assert.equal(
      vIndexes.some(([f]) => f.courseId === 1 && f.lectureId === 1),
      true,
      'Video must index { courseId: 1, lectureId: 1 }'
    );

    const pdfIndexes = PdfImportHistory.schema.indexes();
    assert.equal(
      pdfIndexes.some(([f, opts]) => f.createdAt === 1 && typeof opts?.expireAfterSeconds === 'number'),
      true,
      'PdfImportHistory must have a TTL index to prevent unbounded collection growth'
    );
  });

  it('4. WhatsApp OTP service rejects invalid phone numbers safely', async () => {
    const res = await sendWhatsAppOtp('123', 'Test Student', '123456');
    assert.equal(res.success, false);
  });
});
