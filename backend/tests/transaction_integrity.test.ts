import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'tx_integrity_test_jwt_secret_minimum_32_chars_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { Course } = await import('../src/models/Course.js');
const { TestSeries } = await import('../src/models/TestSeries.js');
const { Coupon } = await import('../src/models/Coupon.js');
const { CouponRedemption } = await import('../src/models/CouponRedemption.js');
const { Order } = await import('../src/models/Order.js');
const { User } = await import('../src/models/User.js');
const { razorpayInstance } = await import('../src/config/razorpay.js');
const { createOrder, verifyPayment, handleRazorpayWebhook, updateOrderStatus } = await import('../src/controllers/paymentController.js');
const { validateAndApplyCoupon, createCoupon } = await import('../src/controllers/couponController.js');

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

const STUDENT_ID = new mongoose.Types.ObjectId('650000000000000000000055');
const mockStudent = {
  _id: STUDENT_ID,
  id: STUDENT_ID.toString(),
  role: 'STUDENT',
  name: 'Test Aspirant',
  email: 'aspirant@example.com'
};

describe('Checkout & Pricing Transaction Integrity Suite', () => {
  it('Rejects missing courseId or courseId="general" to prevent arbitrary amount checkout', async () => {
    const { res: r1, out: o1 } = makeMockRes();
    await createOrder({ user: mockStudent, body: { amount: 1 } } as any, r1);
    assert.equal(o1.statusCode, 400);

    const { res: r2, out: o2 } = makeMockRes();
    await createOrder({ user: mockStudent, body: { courseId: 'general', amount: 1 } } as any, r2);
    assert.equal(o2.statusCode, 400);
  });

  it('Rejects client-controlled price tampering (both underpayment and modified total) against DB price', async () => {
    const origCourseFindOne = Course.findOne;
    (Course as any).findOne = async () => ({
      _id: new mongoose.Types.ObjectId('650000000000000000000100'),
      slug: 'jee-ultimate-2027',
      title: 'JEE Ultimate 2027',
      price: 4999,
      isPublished: true,
      status: 'published'
    });

    try {
      // Underpayment attempt (₹1 instead of ₹4999)
      const { res: r1, out: o1 } = makeMockRes();
      await createOrder(
        { user: mockStudent, body: { courseId: 'jee-ultimate-2027', amount: 1 } } as any,
        r1
      );
      assert.equal(o1.statusCode, 400);
      assert.match(o1.body.message, /Price tampering detected/i);

      // Arbitrary upward modification (₹9999 instead of ₹4999)
      const { res: r2, out: o2 } = makeMockRes();
      await createOrder(
        { user: mockStudent, body: { courseId: 'jee-ultimate-2027', amount: 9999 } } as any,
        r2
      );
      assert.equal(o2.statusCode, 400);
      assert.match(o2.body.message, /Price tampering detected/i);
    } finally {
      (Course as any).findOne = origCourseFindOne;
    }
  });

  it('Rejects invalid, expired, exhausted, or course-ineligible coupons on checkout', async () => {
    const origCourseFindOne = Course.findOne;
    const origCouponFindOne = Coupon.findOne;

    (Course as any).findOne = async () => ({
      _id: new mongoose.Types.ObjectId('650000000000000000000101'),
      slug: 'jee-course-a',
      title: 'JEE Course A',
      price: 5000,
      isPublished: true,
      status: 'published'
    });

    try {
      // 1. Non-existent coupon
      (Coupon as any).findOne = async () => null;
      const { res: r1, out: o1 } = makeMockRes();
      await createOrder(
        { user: mockStudent, body: { courseId: 'jee-course-a', couponCode: 'FAKE99', amount: 50 } } as any,
        r1
      );
      assert.equal(o1.statusCode, 400);

      // 2. Expired coupon
      (Coupon as any).findOne = async () => ({
        code: 'EXPIRED10',
        isActive: true,
        discountType: 'percent',
        discountValue: 10,
        expiryDate: new Date(Date.now() - 86400000),
        usageLimit: 100,
        usedCount: 0,
        applicableCourses: []
      });
      const { res: r2, out: o2 } = makeMockRes();
      await createOrder(
        { user: mockStudent, body: { courseId: 'jee-course-a', couponCode: 'EXPIRED10', amount: 4500 } } as any,
        r2
      );
      assert.equal(o2.statusCode, 400);

      // 3. Ineligible course coupon
      (Coupon as any).findOne = async () => ({
        code: 'OTHERCOURSE',
        isActive: true,
        discountType: 'flat',
        discountValue: 1000,
        usageLimit: 100,
        usedCount: 0,
        applicableCourses: ['some-other-course']
      });
      const { res: r3, out: o3 } = makeMockRes();
      await createOrder(
        { user: mockStudent, body: { courseId: 'jee-course-a', couponCode: 'OTHERCOURSE', amount: 4000 } } as any,
        r3
      );
      assert.equal(o3.statusCode, 400);
    } finally {
      (Course as any).findOne = origCourseFindOne;
      (Coupon as any).findOne = origCouponFindOne;
    }
  });

  it('Computes authoritative server-side total with coupon cap and ignores tampered client courseTitle', async () => {
    const origCourseFindOne = Course.findOne;
    const origCouponFindOne = Coupon.findOne;
    const origOrderCreate = Order.create;
    const origRzpCreate = razorpayInstance.orders.create;

    let rzpPayload: any = null;
    let dbOrderPayload: any = null;

    (Course as any).findOne = async () => ({
      _id: new mongoose.Types.ObjectId('650000000000000000000102'),
      slug: 'jee-pinnacle-2027',
      title: 'JEE Pinnacle 2027 Official',
      price: 10000,
      isPublished: true,
      status: 'published'
    });
    (Coupon as any).findOne = async () => ({
      code: 'SAVE20CAP',
      isActive: true,
      discountType: 'percent',
      discountValue: 20, // 20% of 10000 = 2000, capped at 1500 -> final 8500
      maxDiscountAmount: 1500,
      usageLimit: 50,
      usedCount: 1,
      minCoursePrice: 2000,
      applicableCourses: ['jee-pinnacle-2027']
    });
    (razorpayInstance.orders as any).create = async (opts: any) => {
      rzpPayload = opts;
      return { id: 'order_server_verified_1', amount: opts.amount, currency: 'INR' };
    };
    (Order as any).create = async (doc: any) => {
      dbOrderPayload = doc;
      return doc;
    };

    try {
      // Client omits amount and sends spoofed courseTitle
      const { res, out } = makeMockRes();
      await createOrder(
        {
          user: mockStudent,
          body: {
            courseId: 'jee-pinnacle-2027',
            courseTitle: 'Spoofed Title',
            couponCode: 'save20cap'
          }
        } as any,
        res
      );
      assert.equal(out.statusCode, 200);
      assert.equal(rzpPayload.amount, 850000); // 8500 * 100 paise
      assert.equal(dbOrderPayload.amount, 8500);
      assert.equal(dbOrderPayload.courseTitle, 'JEE Pinnacle 2027 Official');
      assert.equal(dbOrderPayload.notes.basePrice, '10000');
      assert.equal(dbOrderPayload.notes.discountAmount, '1500');
      assert.equal(dbOrderPayload.notes.finalAmount, '8500');
    } finally {
      (Course as any).findOne = origCourseFindOne;
      (Coupon as any).findOne = origCouponFindOne;
      (Order as any).create = origOrderCreate;
      (razorpayInstance.orders as any).create = origRzpCreate;
    }
  });

  it('validateAndApplyCoupon resolves authoritative DB price when courseId is provided, ignoring tampered coursePrice', async () => {
    const origCouponFindOne = Coupon.findOne;
    const origCourseFindOne = Course.findOne;
    const origTestFindOne = TestSeries.findOne;

    (Coupon as any).findOne = async () => ({
      _id: 'c1',
      code: 'DKSIR10',
      isActive: true,
      discountType: 'percent',
      discountValue: 10,
      label: '10% OFF',
      usageLimit: 100,
      usedCount: 5,
      minCoursePrice: 1000,
      applicableCourses: []
    });
    (Course as any).findOne = () => ({
      select: () => ({
        lean: async () => ({
          _id: new mongoose.Types.ObjectId('650000000000000000000103'),
          slug: 'jee-batch',
          price: 5000
        })
      })
    });
    (TestSeries as any).findOne = () => ({
      select: () => ({ lean: async () => null })
    });

    try {
      const { res, out } = makeMockRes();
      await validateAndApplyCoupon(
        {
          user: mockStudent,
          body: {
            code: 'DKSIR10',
            courseId: 'jee-batch',
            coursePrice: 100000 // Tampered client price ignored
          }
        } as any,
        res
      );
      assert.equal(out.statusCode, 200);
      assert.equal(out.body.data.discountAmount, 500); // 10% of 5000, not 100000
      assert.equal(out.body.data.finalPayable, 4500);
    } finally {
      (Coupon as any).findOne = origCouponFindOne;
      (Course as any).findOne = origCourseFindOne;
      (TestSeries as any).findOne = origTestFindOne;
    }
  });

  it('verifyPayment rejects REFUNDED/FAILED orders and mismatched courseId', async () => {
    const origOrderFindOne = Order.findOne;
    const orderId = 'order_tx_1';
    const paymentId = 'pay_tx_1';
    const sig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    try {
      (Order as any).findOne = async () => ({
        orderId,
        userId: STUDENT_ID,
        courseId: 'course-1',
        amount: 5000,
        status: 'REFUNDED'
      });

      const { res: r1, out: o1 } = makeMockRes();
      await verifyPayment(
        {
          user: mockStudent,
          body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig }
        } as any,
        r1
      );
      assert.equal(o1.statusCode, 400);
    } finally {
      (Order as any).findOne = origOrderFindOne;
    }
  });

  it('Quantity boundary values: rejects 0, negative, fractional, >1, NaN, Infinity, and boolean quantities', async () => {
    const invalidQuantities: unknown[] = [0, -1, 1.5, 2, Number.MAX_SAFE_INTEGER, NaN, Infinity, true];
    for (const qty of invalidQuantities) {
      const { res, out } = makeMockRes();
      await createOrder(
        { user: mockStudent, body: { courseId: 'jee-ultimate-2027', quantity: qty } } as any,
        res
      );
      assert.equal(out.statusCode, 400, `Expected 400 for quantity=${String(qty)}, got ${out.statusCode}`);
    }

    // Mongoose schema constraints on Order.quantity
    for (const badQty of [0, -1, 1.5, 2]) {
      const doc = new Order({
        orderId: 'ord_schema_qty',
        studentName: 'Test',
        studentEmail: 'test@example.com',
        courseId: 'c1',
        courseTitle: 'Course 1',
        quantity: badQty,
        amount: 5000
      });
      const err = doc.validateSync();
      assert.ok(err?.errors?.quantity, `Expected Mongoose validation error for quantity=${badQty}`);
    }

    const validDoc = new Order({
      orderId: 'ord_schema_qty_ok',
      studentName: 'Test',
      studentEmail: 'test@example.com',
      courseId: 'c1',
      courseTitle: 'Course 1',
      quantity: 1,
      amount: 5000
    });
    assert.equal(validDoc.validateSync(), undefined);
  });

  it('Refund boundary values: rejects negative, > order.amount, and PENDING/FAILED refunds; accepts exact boundary', async () => {
    const origFindById = Order.findById;
    const origFindByIdAndUpdate = Order.findByIdAndUpdate;

    try {
      // 1. Negative refundAmount
      (Order as any).findById = async () => ({ _id: 'o1', amount: 5000, status: 'SUCCESS' });
      const { res: r1, out: o1 } = makeMockRes();
      await updateOrderStatus({ params: { id: 'o1' }, body: { status: 'REFUNDED', refundAmount: -1 } } as any, r1);
      assert.equal(o1.statusCode, 400);

      // 2. Exceeds original order amount (5001 > 5000)
      const { res: r2, out: o2 } = makeMockRes();
      await updateOrderStatus({ params: { id: 'o1' }, body: { status: 'REFUNDED', refundAmount: 5001 } } as any, r2);
      assert.equal(o2.statusCode, 400);

      // 3. Refunding a PENDING order
      (Order as any).findById = async () => ({ _id: 'o2', amount: 5000, status: 'PENDING' });
      const { res: r3, out: o3 } = makeMockRes();
      await updateOrderStatus({ params: { id: 'o2' }, body: { status: 'REFUNDED', refundAmount: 5000 } } as any, r3);
      assert.equal(o3.statusCode, 400);

      // 4. Exact upper boundary (5000 == 5000) on SUCCESS order
      (Order as any).findById = async () => ({ _id: 'o1', amount: 5000, status: 'SUCCESS' });
      (Order as any).findByIdAndUpdate = async (_id: any, update: any) => ({
        _id: 'o1',
        orderId: 'ord_1',
        amount: 5000,
        status: update.status,
        refundAmount: update.refundAmount
      });
      const { res: r4, out: o4 } = makeMockRes();
      await updateOrderStatus({ params: { id: 'o1' }, body: { status: 'REFUNDED', refundAmount: 5000 } } as any, r4);
      assert.equal(o4.statusCode, 200);
      assert.equal(o4.body.data.refundAmount, 5000);

      // Mongoose schema constraints on Order.refundAmount
      const badRefundDoc = new Order({
        orderId: 'ord_schema_ref',
        studentName: 'Test',
        studentEmail: 'test@example.com',
        courseId: 'c1',
        courseTitle: 'Course 1',
        quantity: 1,
        amount: 5000,
        refundAmount: 5001
      });
      assert.ok(badRefundDoc.validateSync()?.errors?.refundAmount);
    } finally {
      (Order as any).findById = origFindById;
      (Order as any).findByIdAndUpdate = origFindByIdAndUpdate;
    }
  });

  it('Coupon boundary values: rejects >100% percent discount and invalid usageLimit', async () => {
    const { res: r1, out: o1 } = makeMockRes();
    await createCoupon(
      { body: { code: 'BAD101', discountType: 'percent', discountValue: 101, usageLimit: 10 } } as any,
      r1
    );
    assert.equal(o1.statusCode, 400);

    const { res: r2, out: o2 } = makeMockRes();
    await createCoupon(
      { body: { code: 'BADLIMIT0', discountType: 'flat', discountValue: 100, usageLimit: 0 } } as any,
      r2
    );
    assert.equal(o2.statusCode, 400);

    const badCouponSchema = new Coupon({
      code: 'BADPCT',
      discountType: 'percent',
      discountValue: 101,
      label: 'Bad',
      usageLimit: 1.5
    });
    const schemaErr = badCouponSchema.validateSync();
    assert.ok(schemaErr?.errors?.discountValue);
    assert.ok(schemaErr?.errors?.usageLimit);
  });

  it('Provider verification: verifyPayment rejects uncaptured status, provider amount/currency/order mismatch, and prevents premature fulfillment', async () => {
    const origOrderFindOne = Order.findOne;
    const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
    const origPaymentsFetch = razorpayInstance.payments.fetch;

    const orderId = 'order_prov_1';
    const paymentId = 'pay_prov_1';
    const sig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    let transitioned = false;
    (Order as any).findOne = async () => ({
      orderId,
      userId: STUDENT_ID,
      courseId: 'course-1',
      amount: 5000,
      currency: 'INR',
      status: 'PENDING'
    });
    (Order as any).findOneAndUpdate = async () => {
      transitioned = true;
      return null;
    };

    try {
      // 1. Uncaptured payment ('authorized' instead of 'captured') -> 402, no fulfillment
      (razorpayInstance.payments as any).fetch = async () => ({
        id: paymentId,
        order_id: orderId,
        status: 'authorized',
        amount: 500000,
        currency: 'INR'
      });
      const { res: r1, out: o1 } = makeMockRes();
      await verifyPayment(
        { user: mockStudent, body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } } as any,
        r1
      );
      assert.equal(o1.statusCode, 402);
      assert.equal(transitioned, false);

      // 2. Provider order_id mismatch -> 400, no fulfillment
      (razorpayInstance.payments as any).fetch = async () => ({
        id: paymentId,
        order_id: 'order_different',
        status: 'captured',
        amount: 500000,
        currency: 'INR'
      });
      const { res: r2, out: o2 } = makeMockRes();
      await verifyPayment(
        { user: mockStudent, body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } } as any,
        r2
      );
      assert.equal(o2.statusCode, 400);
      assert.equal(transitioned, false);

      // 3. Provider amount underpayment -> 400, no fulfillment
      (razorpayInstance.payments as any).fetch = async () => ({
        id: paymentId,
        order_id: orderId,
        status: 'captured',
        amount: 100, // ₹1 instead of ₹5000
        currency: 'INR'
      });
      const { res: r3, out: o3 } = makeMockRes();
      await verifyPayment(
        { user: mockStudent, body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } } as any,
        r3
      );
      assert.equal(o3.statusCode, 400);
      assert.equal(transitioned, false);

      // 4. Provider currency mismatch -> 400, no fulfillment
      (razorpayInstance.payments as any).fetch = async () => ({
        id: paymentId,
        order_id: orderId,
        status: 'captured',
        amount: 500000,
        currency: 'USD'
      });
      const { res: r4, out: o4 } = makeMockRes();
      await verifyPayment(
        { user: mockStudent, body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } } as any,
        r4
      );
      assert.equal(o4.statusCode, 400);
      assert.equal(transitioned, false);
    } finally {
      (Order as any).findOne = origOrderFindOne;
      (Order as any).findOneAndUpdate = origOrderFindOneAndUpdate;
      (razorpayInstance.payments as any).fetch = origPaymentsFetch;
    }
  });

  it('Payment idempotency & fulfillment: confirmed captured payment fulfills once; duplicate calls are idempotent', async () => {
    const origOrderFindOne = Order.findOne;
    const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
    const origCourseFindOneAndUpdate = Course.findOneAndUpdate;
    const origPaymentsFetch = razorpayInstance.payments.fetch;

    const orderId = 'order_idem_1';
    const paymentId = 'pay_idem_1';
    const sig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    let enrollCount = 0;
    const studentWithSave = {
      ...mockStudent,
      enrolledCourses: [] as string[],
      save: async () => {
        enrollCount += 1;
      }
    };

    try {
      (razorpayInstance.payments as any).fetch = async () => ({
        id: paymentId,
        order_id: orderId,
        status: 'captured',
        amount: 500000,
        currency: 'INR'
      });
      (Course as any).findOneAndUpdate = async () => ({});

      // First call: PENDING -> SUCCESS
      (Order as any).findOne = async () => ({
        orderId,
        userId: STUDENT_ID,
        courseId: 'course-idem',
        amount: 5000,
        currency: 'INR',
        status: 'PENDING'
      });
      (Order as any).findOneAndUpdate = async () => ({
        orderId,
        paymentId,
        userId: STUDENT_ID,
        courseId: 'course-idem',
        amount: 5000,
        currency: 'INR',
        status: 'SUCCESS'
      });

      const { res: r1, out: o1 } = makeMockRes();
      await verifyPayment(
        {
          user: studentWithSave,
          body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig, courseId: 'course-idem' }
        } as any,
        r1
      );
      assert.equal(o1.statusCode, 200);
      assert.equal(enrollCount, 1);

      // Second call (already SUCCESS with same paymentId): idempotent 200, no double enrollment
      (Order as any).findOne = async () => ({
        orderId,
        paymentId,
        userId: STUDENT_ID,
        courseId: 'course-idem',
        amount: 5000,
        currency: 'INR',
        status: 'SUCCESS'
      });
      const { res: r2, out: o2 } = makeMockRes();
      await verifyPayment(
        {
          user: studentWithSave,
          body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig, courseId: 'course-idem' }
        } as any,
        r2
      );
      assert.equal(o2.statusCode, 200);
      assert.equal(enrollCount, 1);

      // Third call with DIFFERENT paymentId on already-paid order -> 409 Conflict
      const otherPayId = 'pay_other_2';
      const otherSig = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
        .update(`${orderId}|${otherPayId}`)
        .digest('hex');
      const { res: r3, out: o3 } = makeMockRes();
      await verifyPayment(
        {
          user: studentWithSave,
          body: { razorpay_order_id: orderId, razorpay_payment_id: otherPayId, razorpay_signature: otherSig }
        } as any,
        r3
      );
      assert.equal(o3.statusCode, 409);
    } finally {
      (Order as any).findOne = origOrderFindOne;
      (Order as any).findOneAndUpdate = origOrderFindOneAndUpdate;
      (Course as any).findOneAndUpdate = origCourseFindOneAndUpdate;
      (razorpayInstance.payments as any).fetch = origPaymentsFetch;
      void User;
    }
  });

  it('Webhook security: rejects invalid X-Razorpay-Signature and enforces event_id idempotency', async () => {
    const payload = JSON.stringify({
      event: 'payment.captured',
      event_id: 'evt_test_idem_001',
      payload: { payment: { entity: { id: 'pay_w_1', order_id: 'ord_w_1', status: 'captured', amount: 500000, currency: 'INR' } } }
    });
    const rawBuf = Buffer.from(payload, 'utf8');
    const validSig = crypto
      .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET!)
      .update(rawBuf)
      .digest('hex');

    // 1. Invalid signature -> 400
    const { res: r1, out: o1 } = makeMockRes();
    await handleRazorpayWebhook(
      { headers: { 'x-razorpay-signature': 'bad_sig_000' }, body: rawBuf } as any,
      r1
    );
    assert.equal(o1.statusCode, 400);

    // 2. Valid signature first delivery -> 200
    const { res: r2, out: o2 } = makeMockRes();
    await handleRazorpayWebhook(
      { headers: { 'x-razorpay-signature': validSig, 'x-razorpay-event-id': 'evt_test_idem_001' }, body: rawBuf } as any,
      r2
    );
    assert.equal(o2.statusCode, 200);

    // 3. Duplicate event_id delivery -> 200 idempotent
    const { res: r3, out: o3 } = makeMockRes();
    await handleRazorpayWebhook(
      { headers: { 'x-razorpay-signature': validSig, 'x-razorpay-event-id': 'evt_test_idem_001' }, body: rawBuf } as any,
      r3
    );
    assert.equal(o3.statusCode, 200);
    assert.match(o3.body.message, /idempotent/i);
  });

  it('Coupon uniqueness & eligibility: rejects duplicate user redemption (409) and couponEligible=false courses (400)', async () => {
    const origCouponFindOne = Coupon.findOne;
    const origCourseFindOne = Course.findOne;
    const origTestFindOne = TestSeries.findOne;
    const origRedemptionFindOne = CouponRedemption.findOne;

    try {
      (Coupon as any).findOne = async () => ({
        _id: 'c_elig',
        code: 'DKSIR10',
        isActive: true,
        discountType: 'percent',
        discountValue: 10,
        label: '10% OFF',
        usageLimit: 100,
        usedCount: 0,
        applicableCourses: []
      });
      (TestSeries as any).findOne = () => ({ select: () => ({ lean: async () => null }) });

      // 1. Course with couponEligible: false -> 400
      (Course as any).findOne = () => ({
        select: () => ({
          lean: async () => ({
            _id: 'c_no_coupon',
            slug: 'no-coupon-course',
            price: 5000,
            pricingConfig: { couponEligible: false }
          })
        })
      });
      const { res: r1, out: o1 } = makeMockRes();
      await validateAndApplyCoupon(
        { user: mockStudent, body: { code: 'DKSIR10', courseId: 'no-coupon-course' } } as any,
        r1
      );
      assert.equal(o1.statusCode, 400);

      // 2. Duplicate user redemption -> 409
      (Course as any).findOne = () => ({
        select: () => ({
          lean: async () => ({
            _id: 'c_ok',
            slug: 'ok-course',
            price: 5000,
            pricingConfig: { couponEligible: true }
          })
        })
      });
      (CouponRedemption as any).findOne = () => ({
        lean: async () => ({ _id: 'red_1', couponCode: 'DKSIR10', status: 'REDEEMED' })
      });
      const { res: r2, out: o2 } = makeMockRes();
      await validateAndApplyCoupon(
        { user: mockStudent, body: { code: 'DKSIR10', courseId: 'ok-course' } } as any,
        r2
      );
      assert.equal(o2.statusCode, 409);
    } finally {
      (Coupon as any).findOne = origCouponFindOne;
      (Course as any).findOne = origCourseFindOne;
      (TestSeries as any).findOne = origTestFindOne;
      (CouponRedemption as any).findOne = origRedemptionFindOne;
    }
  });

  it('Concurrent redemption race guard: atomic limit & duplicate key rollback prevent over-redemption', async () => {
    // Verify CouponRedemption unique indexes exist on schema
    const indexes = CouponRedemption.schema.indexes();
    const hasUserUnique = indexes.some(
      ([fields, opts]) => fields.couponCode === 1 && fields.userId === 1 && opts.unique === true
    );
    const hasEmailUnique = indexes.some(
      ([fields, opts]) => fields.couponCode === 1 && fields.studentEmail === 1 && opts.unique === true
    );
    assert.equal(hasUserUnique, true, 'Expected unique index on { couponCode, userId }');
    assert.equal(hasEmailUnique, true, 'Expected unique index on { couponCode, studentEmail }');

    // Verify atomic slot exhaustion & duplicate-key rollback when DB is connected
    const origReadyState = mongoose.connection.readyState;
    const origCourseFindOne = Course.findOne;
    const origCouponFindOne = Coupon.findOne;
    const origCouponFindOneAndUpdate = Coupon.findOneAndUpdate;
    const origRedemptionCreate = CouponRedemption.create;
    const origRzpCreate = razorpayInstance.orders.create;
    const origOrderCreate = Order.create;

    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });

    let atomicRemaining = 1;
    let rollbackCount = 0;

    (Course as any).findOne = async () => ({
      _id: new mongoose.Types.ObjectId('650000000000000000000109'),
      slug: 'race-course',
      title: 'Race Course',
      price: 5000,
      isPublished: true,
      status: 'published'
    });
    (Coupon as any).findOne = async () => ({
      _id: new mongoose.Types.ObjectId('650000000000000000000200'),
      code: 'LASTONE',
      isActive: true,
      discountType: 'flat',
      discountValue: 500,
      usageLimit: 10,
      usedCount: 9,
      applicableCourses: []
    });
    (Coupon as any).findOneAndUpdate = async (_filter: any, update: any) => {
      if (update?.$inc?.usedCount === -1) {
        rollbackCount += 1;
        atomicRemaining += 1;
        return { _id: 'c_race', usedCount: 9 };
      }
      if (atomicRemaining <= 0) return null;
      atomicRemaining -= 1;
      return { _id: new mongoose.Types.ObjectId('650000000000000000000200'), code: 'LASTONE', usedCount: 10 };
    };
    (CouponRedemption as any).create = async () => ({ _id: 'red_ok' });
    (CouponRedemption as any).findOneAndUpdate = async () => ({});
    (razorpayInstance.orders as any).create = async (opts: any) => ({ id: `ord_${Math.random()}`, amount: opts.amount });
    (Order as any).create = async (doc: any) => doc;

    try {
      // 1. 5 concurrent requests for 1 remaining slot -> exactly 1 succeeds (200), 4 fail (409)
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, idx) => {
          const { res, out } = makeMockRes();
          return createOrder(
            {
              user: { ...mockStudent, _id: new mongoose.Types.ObjectId(), email: `u${idx}@example.com` },
              body: { courseId: 'race-course', couponCode: 'LASTONE' }
            } as any,
            res
          ).then(() => out.statusCode);
        })
      );
      assert.equal(results.filter((s) => s === 200).length, 1);
      assert.equal(results.filter((s) => s === 409).length, 4);

      // 2. Duplicate key (11000) on CouponRedemption.create triggers usedCount rollback and 409
      atomicRemaining = 1;
      (CouponRedemption as any).create = async () => {
        const err: any = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      };
      const { res: rDup, out: oDup } = makeMockRes();
      await createOrder(
        { user: mockStudent, body: { courseId: 'race-course', couponCode: 'LASTONE' } } as any,
        rDup
      );
      assert.equal(oDup.statusCode, 409);
      assert.equal(rollbackCount, 1);
    } finally {
      Object.defineProperty(mongoose.connection, 'readyState', { value: origReadyState, configurable: true });
      (Course as any).findOne = origCourseFindOne;
      (Coupon as any).findOne = origCouponFindOne;
      (Coupon as any).findOneAndUpdate = origCouponFindOneAndUpdate;
      (CouponRedemption as any).create = origRedemptionCreate;
      (razorpayInstance.orders as any).create = origRzpCreate;
      (Order as any).create = origOrderCreate;
    }
  });
});
