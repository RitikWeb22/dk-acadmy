import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'idor_test_jwt_secret_minimum_32_characters_long_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { Order } = await import('../src/models/Order.js');
const { TestSeries } = await import('../src/models/TestSeries.js');
const { TestSubmission } = await import('../src/models/TestSubmission.js');
const { Course } = await import('../src/models/Course.js');
const { PlaybackSession } = await import('../src/models/PlaybackSession.js');
const { Doubt } = await import('../src/models/Doubt.js');
const { LiveSession } = await import('../src/models/LiveSession.js');
const { User } = await import('../src/models/User.js');

const { verifyPayment } = await import('../src/controllers/paymentController.js');
const {
  getTestSeriesSubmissionStatus,
  getTestSeriesSubmissionSolution,
  getTestProgress,
  autosaveTestProgress,
  unlockTestSeries
} = await import('../src/controllers/testSeriesController.js');
const { lmsVideoController } = await import('../src/controllers/lmsVideoController.js');
const { getDoubts, toggleLikeDoubt } = await import('../src/controllers/doubtController.js');
const { getLiveSessionById, getCourseLiveStatuses } = await import('../src/controllers/liveController.js');
const {
  updateStaffPasswordByAdmin,
  updateStaffByAdmin,
  updateStudentByAdmin
} = await import('../src/controllers/authController.js');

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

const STUDENT_A_ID = new mongoose.Types.ObjectId('650000000000000000000001');
const STUDENT_B_ID = new mongoose.Types.ObjectId('650000000000000000000002');
const ADMIN_A_ID = new mongoose.Types.ObjectId('650000000000000000000010');
const ADMIN_B_ID = new mongoose.Types.ObjectId('650000000000000000000011');

const studentBUser = {
  _id: STUDENT_B_ID,
  id: STUDENT_B_ID.toString(),
  role: 'STUDENT',
  email: 'studentb@example.com',
  name: 'Student B',
  enrolledCourses: []
};

describe('Object-Level Authorization (IDOR) & Cross-Account Isolation Tests', () => {
  it('Cross-account Order IDOR: Student B cannot verify or unlock using Student A order', async () => {
    const origOrderFindOne = Order.findOne;
    const orderId = 'order_studentA_123';
    const paymentId = 'pay_studentA_123';
    const sig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    (Order as any).findOne = async () => ({
      orderId,
      paymentId,
      userId: STUDENT_A_ID,
      studentEmail: 'studenta@example.com',
      courseId: 'paid-jee-test-1',
      amount: 4999,
      status: 'SUCCESS'
    });

    try {
      // 1. verifyPayment rejects Student B with 403
      const { res: r1, out: o1 } = makeMockRes();
      await verifyPayment(
        {
          user: studentBUser,
          body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig }
        } as any,
        r1
      );
      assert.equal(o1.statusCode, 403);

      // 2. unlockTestSeries rejects Student B with 403
      const { res: r2, out: o2 } = makeMockRes();
      await unlockTestSeries(
        {
          user: studentBUser,
          params: { id: 'paid-jee-test-1' },
          body: { paymentId }
        } as any,
        r2
      );
      assert.equal(o2.statusCode, 403);
    } finally {
      (Order as any).findOne = origOrderFindOne;
    }
  });

  it('Cross-account TestSeries IDOR: Student B cannot access Student A submission status, solutions, or progress', async () => {
    const origSubFindOne = TestSubmission.findOne;
    const origTestFindOne = TestSeries.findOne;

    (TestSubmission as any).findOne = async () => ({
      submissionId: 'sub_studentA_001',
      testId: 'test_1',
      studentId: STUDENT_A_ID.toString(),
      studentEmail: 'studenta@example.com',
      submittedAt: new Date(),
      solutionSchedule: {
        enabled: false,
        releaseDelayHours: 0,
        solutionUnlockAt: new Date(Date.now() - 1000)
      }
    });
    (TestSeries as any).findOne = () => ({
      select: () => ({
        lean: async () => ({ id: 'test_1', slug: 'test-1', status: 'Published' })
      }),
      then: (resolve: any) => resolve({ id: 'test_1', slug: 'test-1', status: 'Published' })
    });

    try {
      const { res: r1, out: o1 } = makeMockRes();
      await getTestSeriesSubmissionStatus(
        { user: studentBUser, params: { submissionId: 'sub_studentA_001' } } as any,
        r1
      );
      assert.equal(o1.statusCode, 403);

      const { res: r2, out: o2 } = makeMockRes();
      await getTestSeriesSubmissionSolution(
        { user: studentBUser, params: { submissionId: 'sub_studentA_001' } } as any,
        r2
      );
      assert.equal(o2.statusCode, 403);

      const { res: r3, out: o3 } = makeMockRes();
      await getTestProgress(
        { user: studentBUser, params: { id: 'test_1' }, query: { studentId: STUDENT_A_ID.toString() } } as any,
        r3
      );
      assert.equal(o3.statusCode, 403);

      const { res: r4, out: o4 } = makeMockRes();
      await autosaveTestProgress(
        {
          user: studentBUser,
          params: { id: 'test_1' },
          body: { studentId: STUDENT_A_ID.toString(), responses: {} }
        } as any,
        r4
      );
      assert.equal(o4.statusCode, 403);
    } finally {
      (TestSubmission as any).findOne = origSubFindOne;
      (TestSeries as any).findOne = origTestFindOne;
    }
  });

  it('Cross-account LMS IDOR: Unenrolled Student B cannot get playback token, progress, notes, or heartbeat Student A session', async () => {
    const origCourseFindOne = Course.findOne;
    const origSessionFindOne = PlaybackSession.findOne;

    const paidCourse = {
      _id: new mongoose.Types.ObjectId('650000000000000000000099'),
      slug: 'paid-jee-course',
      price: 4999,
      isFree: false,
      curriculumSections: [{ lectures: [{ id: 'lec_paid_1', isFreePreview: false }] }]
    };

    (Course as any).findOne = () => ({
      select: () => ({ lean: async () => paidCourse }),
      lean: async () => paidCourse,
      then: (resolve: any) => resolve(paidCourse)
    });
    (PlaybackSession as any).findOne = async () => ({
      sessionId: 'sess_studentA',
      studentId: STUDENT_A_ID,
      deviceFingerprint: 'fp_A',
      isActive: true,
      revoked: false
    });

    try {
      const { res: r1, out: o1 } = makeMockRes();
      await lmsVideoController.getPlaybackToken(
        {
          user: studentBUser,
          body: {
            courseId: 'paid-jee-course',
            lectureId: 'lec_paid_1',
            videoId: 'vid_1',
            deviceFingerprint: 'fp_B'
          }
        } as any,
        r1
      );
      assert.equal(o1.statusCode, 403);

      const { res: r2, out: o2 } = makeMockRes();
      await lmsVideoController.getCourseProgress(
        { user: studentBUser, params: { courseId: 'paid-jee-course' } } as any,
        r2
      );
      assert.equal(o2.statusCode, 403);

      const { res: r3, out: o3 } = makeMockRes();
      await lmsVideoController.saveLectureNotes(
        {
          user: studentBUser,
          body: { courseId: 'paid-jee-course', lectureId: 'lec_paid_1', notes: 'test' }
        } as any,
        r3
      );
      assert.equal(o3.statusCode, 403);

      const { res: r4, out: o4 } = makeMockRes();
      await lmsVideoController.sessionHeartbeat(
        {
          user: studentBUser,
          body: { sessionId: 'sess_studentA', deviceFingerprint: 'fp_A' }
        } as any,
        r4
      );
      assert.equal(o4.statusCode, 403);
    } finally {
      (Course as any).findOne = origCourseFindOne;
      (PlaybackSession as any).findOne = origSessionFindOne;
    }
  });

  it('Cross-account Doubt IDOR: Unenrolled Student B cannot like Student A paid-course doubt and getDoubts scopes to own/allowed courses', async () => {
    const origDoubtFindById = Doubt.findById;
    const origDoubtFind = Doubt.find;
    const origDoubtCount = Doubt.countDocuments;
    const origCourseFindOne = Course.findOne;
    const origCourseFind = Course.find;

    let capturedFilter: any = null;

    (Doubt as any).findById = async () => ({
      _id: 'doubt_1',
      studentId: STUDENT_A_ID,
      courseId: 'paid-jee-course',
      likedBy: []
    });
    (Course as any).findOne = () => ({
      select: () => ({ lean: async () => ({ _id: 'c1', price: 4999, isFree: false }) })
    });
    (Course as any).find = () => ({
      select: () => ({ lean: async () => [] })
    });
    (Doubt as any).find = (filter: any) => {
      capturedFilter = filter;
      return {
        sort: () => ({
          skip: () => ({
            limit: () => ({
              select: () => ({ lean: async () => [] }),
              lean: async () => []
            })
          })
        })
      };
    };
    (Doubt as any).countDocuments = async () => 0;

    try {
      const { res: r1, out: o1 } = makeMockRes();
      await toggleLikeDoubt({ user: studentBUser, params: { id: 'doubt_1' } } as any, r1);
      assert.equal(o1.statusCode, 403);

      const { res: r2, out: o2 } = makeMockRes();
      await getDoubts({ user: studentBUser, query: {} } as any, r2);
      assert.equal(o2.statusCode, 200);
      assert.ok(capturedFilter.$and, 'Expected getDoubts to enforce ownership/enrollment filter for students');
    } finally {
      (Doubt as any).findById = origDoubtFindById;
      (Doubt as any).find = origDoubtFind;
      (Doubt as any).countDocuments = origDoubtCount;
      (Course as any).findOne = origCourseFindOne;
      (Course as any).find = origCourseFind;
    }
  });

  it('Cross-account Live Session IDOR: Unenrolled Student B cannot view paid live session or paid streamUrl', async () => {
    const origLiveFindOne = LiveSession.findOne;
    const origLiveFind = LiveSession.find;
    const origCourseFindOne = Course.findOne;

    (LiveSession as any).findOne = () => ({
      lean: async () => ({
        roomId: 'paid-room-1',
        batchId: 'paid-jee-course',
        courseId: 'paid-jee-course',
        streamUrl: 'https://secret.stream/live.m3u8',
        bannedChatUserIds: ['u1']
      })
    });
    (LiveSession as any).find = () => ({
      lean: async () => [
        {
          roomId: 'paid-room-1',
          lectureId: 'lec_paid_1',
          streamUrl: 'https://secret.stream/live.m3u8',
          bannedChatUserIds: ['u1']
        }
      ]
    });
    (Course as any).findOne = async () => ({
      _id: 'c_paid',
      slug: 'paid-jee-course',
      price: 4999,
      isFree: false,
      curriculumSections: [
        { lectures: [{ id: 'lec_paid_1', lessonType: 'live_class', liveStreamUrl: 'https://secret.stream/live.m3u8' }] }
      ]
    });

    try {
      const { res: r1, out: o1 } = makeMockRes();
      await getLiveSessionById({ user: studentBUser, params: { roomId: 'paid-room-1' } } as any, r1);
      assert.equal(o1.statusCode, 403);

      const { res: r2, out: o2 } = makeMockRes();
      await getCourseLiveStatuses({ user: studentBUser, params: { courseId: 'paid-jee-course' } } as any, r2);
      assert.equal(o2.statusCode, 200);
      assert.equal(o2.body.data.lectures.lec_paid_1.streamUrl, '');
      assert.equal(o2.body.data.lectures.lec_paid_1.bannedChatUserIds, undefined);
      assert.equal(o2.body.data.activeSessions[0].streamUrl, undefined);
    } finally {
      (LiveSession as any).findOne = origLiveFindOne;
      (LiveSession as any).find = origLiveFind;
      (Course as any).findOne = origCourseFindOne;
    }
  });

  it('Admin Hierarchy Isolation: ADMIN cannot modify sibling ADMIN or SUPER_ADMIN, or edit staff via student endpoint', async () => {
    const origUserFindById = User.findById;

    const adminRequester = {
      _id: ADMIN_A_ID,
      id: ADMIN_A_ID.toString(),
      role: 'ADMIN',
      email: 'adminA@dkacademy.com'
    };

    (User as any).findById = () => ({
      select: async () => ({
        _id: ADMIN_B_ID,
        role: 'ADMIN',
        name: 'Other Admin',
        email: 'adminB@dkacademy.com'
      }),
      then: (resolve: any) =>
        resolve({
          _id: ADMIN_B_ID,
          role: 'ADMIN',
          name: 'Other Admin',
          email: 'adminB@dkacademy.com'
        })
    });

    try {
      const { res: r1, out: o1 } = makeMockRes();
      await updateStaffPasswordByAdmin(
        { user: adminRequester, params: { id: ADMIN_B_ID.toString() }, body: { password: 'newpassword123' } } as any,
        r1
      );
      assert.equal(o1.statusCode, 403);

      const { res: r2, out: o2 } = makeMockRes();
      await updateStaffByAdmin(
        { user: adminRequester, params: { id: ADMIN_B_ID.toString() }, body: { name: 'Hacked' } } as any,
        r2
      );
      assert.equal(o2.statusCode, 403);

      const { res: r3, out: o3 } = makeMockRes();
      await updateStudentByAdmin(
        { user: adminRequester, params: { id: ADMIN_B_ID.toString() }, body: { status: 'SUSPENDED' } } as any,
        r3
      );
      assert.equal(o3.statusCode, 403);
    } finally {
      (User as any).findById = origUserFindById;
    }
  });
});
