import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import ejs from 'ejs';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { razorpayInstance } from '../config/razorpay.js';
import { User } from '../models/User.js';
import { Order } from '../models/Order.js';
import { Course } from '../models/Course.js';
import { TestSeries } from '../models/TestSeries.js';
import { DppPyq } from '../models/DppPyq.js';
import { Coupon } from '../models/Coupon.js';
import { CouponRedemption } from '../models/CouponRedemption.js';
import { WebhookEvent } from '../models/WebhookEvent.js';
import { broadcastPaymentSuccess, broadcastCMSUpdated } from '../sockets/socket.js';
import { getPagination } from '../utils/sanitize.js';
import { invalidateAnalyticsCache } from './analyticsController.js';
import { invalidateDppPyqCache } from './dppPyqController.js';
import { logger } from '../config/logger.js';
const isUnsupportedTransactionError = (err) => {
    const msg = String(err?.message || '');
    return (err?.code === 20 ||
        err?.codeName === 'IllegalOperation' ||
        /Transaction numbers are only allowed on a replica set member or mongos|Sessions are not supported|does not support transactions/i.test(msg));
};
/**
 * Executes multi-document payment state changes inside a MongoDB ACID transaction when
 * connected to a replica set / mongos, rolling back cleanly on any failure. Falls back
 * safely when running against disconnected unit-test mocks or standalone mongod instances.
 */
export async function runInPaymentTransaction(work) {
    const isConnected = mongoose.connection?.readyState === 1;
    if (!isConnected || typeof mongoose.startSession !== 'function') {
        return work(null);
    }
    let session = null;
    try {
        session = await mongoose.startSession();
    }
    catch (startErr) {
        if (isUnsupportedTransactionError(startErr)) {
            logger.warn('[Payment Transaction] MongoDB sessions unsupported; executing without transaction');
            return work(null);
        }
        throw startErr;
    }
    try {
        let attempts = 0;
        while (true) {
            attempts += 1;
            try {
                session.startTransaction({
                    readConcern: { level: 'snapshot' },
                    writeConcern: { w: 'majority' }
                });
                const result = await work(session);
                await session.commitTransaction();
                return result;
            }
            catch (txErr) {
                try {
                    if (session.inTransaction()) {
                        await session.abortTransaction();
                    }
                }
                catch (abortErr) {
                    logger.warn({ err: abortErr?.message }, '[Payment Transaction] Abort cleanup warning');
                }
                if (isUnsupportedTransactionError(txErr)) {
                    logger.warn('[Payment Transaction] Standalone MongoDB detected; falling back to non-transactional writes');
                    await session.endSession().catch(() => { });
                    session = null;
                    return work(null);
                }
                const labels = Array.isArray(txErr?.errorLabels)
                    ? txErr.errorLabels
                    : typeof txErr?.hasErrorLabel === 'function'
                        ? [
                            ...(txErr.hasErrorLabel('TransientTransactionError') ? ['TransientTransactionError'] : []),
                            ...(txErr.hasErrorLabel('UnknownTransactionCommitResult') ? ['UnknownTransactionCommitResult'] : [])
                        ]
                        : [];
                const isRetryable = labels.includes('TransientTransactionError') ||
                    labels.includes('UnknownTransactionCommitResult');
                if (isRetryable && attempts < 3) {
                    logger.warn({ attempt: attempts, err: txErr?.message }, '[Payment Transaction] Retrying transient error');
                    continue;
                }
                throw txErr;
            }
        }
    }
    finally {
        if (session) {
            await session.endSession().catch(() => { });
        }
    }
}
export const createOrder = async (req, res) => {
    try {
        const { amount, quantity = 1, courseId, courseTitle, studentName, studentEmail, studentPhone, couponCode, parentDetails, studentMeta } = req.body;
        // Strict server-side quantity validation (positive integer within permitted limit [1..1])
        const parsedQuantity = Number(quantity);
        if (typeof quantity === 'boolean' ||
            !Number.isFinite(parsedQuantity) ||
            !Number.isInteger(parsedQuantity) ||
            parsedQuantity < 1 ||
            parsedQuantity > 1) {
            res.status(400).json({
                success: false,
                message: 'Invalid purchase quantity: Quantity must be a positive integer (1 per course/test enrollment).'
            });
            return;
        }
        const cleanCourseId = String(courseId || '').trim();
        if (!cleanCourseId || cleanCourseId.toLowerCase() === 'general') {
            res.status(400).json({
                success: false,
                message: 'A valid courseId or test series identifier is required to create a payment order.'
            });
            return;
        }
        // Look up authoritative item & price from Database (never trust client-supplied price or title)
        const isOid = mongoose.isValidObjectId(cleanCourseId);
        const course = await Course.findOne({
            $or: [
                ...(isOid ? [{ _id: cleanCourseId }] : []),
                { slug: cleanCourseId }
            ]
        });
        let targetItem = null;
        if (course && typeof course.price === 'number') {
            if (course.isPublished === false || String(course.status || '').toLowerCase() === 'draft') {
                res.status(400).json({ success: false, message: 'This course is not currently open for enrollment.' });
                return;
            }
            targetItem = {
                _id: String(course._id),
                slug: course.slug,
                title: course.title,
                price: Number(course.price),
                couponEligible: course.pricingConfig?.couponEligible !== false
            };
        }
        else {
            const test = await TestSeries.findOne({
                $or: [
                    ...(isOid ? [{ _id: cleanCourseId }] : []),
                    { id: cleanCourseId },
                    { slug: cleanCourseId }
                ]
            });
            if (test && typeof test.price === 'number') {
                if (test.isPublished === false || String(test.status || '').toLowerCase() === 'draft') {
                    res.status(400).json({ success: false, message: 'This test series is not currently open for purchase.' });
                    return;
                }
                targetItem = {
                    _id: String(test._id),
                    slug: test.slug,
                    id: test.id,
                    title: test.title,
                    price: Number(test.price)
                };
            }
            else {
                const dppPyq = await DppPyq.findOne({
                    $or: [
                        ...(isOid ? [{ _id: cleanCourseId }] : []),
                        { id: cleanCourseId },
                        { slug: cleanCourseId }
                    ]
                });
                if (dppPyq) {
                    const dppStatus = String(dppPyq.status || '').toLowerCase();
                    if (dppStatus === 'draft' || dppStatus === 'scheduled' || dppStatus === 'archived') {
                        res.status(400).json({ success: false, message: 'This PYQ/DPP set is not currently open for purchase.' });
                        return;
                    }
                    const isPaidSet = dppPyq.isFree === false || String(dppPyq.accessMode || '').toLowerCase() === 'paid';
                    if (!isPaidSet) {
                        res.status(400).json({ success: false, message: 'This PYQ/DPP set is free and does not require payment checkout.' });
                        return;
                    }
                    targetItem = {
                        _id: String(dppPyq._id),
                        slug: dppPyq.slug,
                        id: dppPyq.id,
                        title: dppPyq.title,
                        price: Number(dppPyq.price || 0)
                    };
                }
            }
        }
        if (!targetItem) {
            res.status(404).json({
                success: false,
                message: `Requested course, test series, or PYQ/DPP set ("${cleanCourseId}") was not found.`
            });
            return;
        }
        if (targetItem.price <= 0) {
            res.status(400).json({
                success: false,
                message: 'This item is free and does not require payment checkout.'
            });
            return;
        }
        let discountAmount = 0;
        const subtotal = targetItem.price * parsedQuantity;
        let authoritativeAmount = subtotal;
        const normalizedCouponCode = couponCode ? String(couponCode).trim().toUpperCase() : '';
        let reservedCouponId = null;
        if (normalizedCouponCode) {
            if (targetItem.couponEligible === false) {
                res.status(400).json({ success: false, message: 'Coupons are not eligible for this course.' });
                return;
            }
            const coupon = await Coupon.findOne({ code: normalizedCouponCode, isActive: true });
            if (!coupon) {
                res.status(400).json({ success: false, message: 'Invalid or inactive coupon code.' });
                return;
            }
            const now = new Date();
            const isNotExpired = !coupon.expiryDate || new Date(coupon.expiryDate) > now;
            if (!isNotExpired) {
                res.status(400).json({ success: false, message: 'This coupon code has expired.' });
                return;
            }
            const withinUsageLimit = !coupon.usageLimit || coupon.usedCount < coupon.usageLimit;
            if (!withinUsageLimit) {
                res.status(400).json({ success: false, message: 'This coupon has reached its maximum redemption limit.' });
                return;
            }
            const meetsMinPrice = !coupon.minCoursePrice || targetItem.price >= coupon.minCoursePrice;
            if (!meetsMinPrice) {
                res.status(400).json({
                    success: false,
                    message: `This coupon requires a minimum course price of ₹${coupon.minCoursePrice}.`
                });
                return;
            }
            const applicableList = Array.isArray(coupon.applicableCourses)
                ? coupon.applicableCourses.map((c) => String(c).trim()).filter(Boolean)
                : [];
            const candidateIds = [cleanCourseId, targetItem._id, targetItem.slug, targetItem.id].filter(Boolean);
            const isApplicableToCourse = applicableList.length === 0 ||
                applicableList.includes('ALL') ||
                candidateIds.some((cid) => applicableList.includes(cid));
            if (!isApplicableToCourse) {
                res.status(400).json({ success: false, message: 'This coupon is not applicable to the selected item.' });
                return;
            }
            if (coupon.discountType === 'percent') {
                discountAmount = Math.round((targetItem.price * coupon.discountValue) / 100);
                if (coupon.maxDiscountAmount) {
                    discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
                }
            }
            else {
                discountAmount = Math.min(coupon.discountValue, targetItem.price);
            }
            authoritativeAmount = Math.max(0, Math.round((targetItem.price - discountAmount) * 100) / 100);
            reservedCouponId = coupon._id;
        }
        if (authoritativeAmount <= 0) {
            res.status(400).json({
                success: false,
                message: 'Final payable amount must be greater than ₹0 for payment gateway checkout.'
            });
            return;
        }
        // Reject client-controlled price tampering if client sent an amount that deviates from server-computed total
        if (amount !== undefined && amount !== null && amount !== '') {
            const numericAmount = Number(amount);
            if (!Number.isFinite(numericAmount) ||
                numericAmount <= 0 ||
                numericAmount < Math.floor(authoritativeAmount) ||
                Math.abs(numericAmount - authoritativeAmount) > 1) {
                res.status(400).json({
                    success: false,
                    message: `Invalid payment amount: Server-calculated total is ₹${authoritativeAmount} for "${targetItem.title}", but received ₹${amount}. Price tampering detected.`
                });
                return;
            }
        }
        const options = {
            amount: Math.round(authoritativeAmount * 100), // convert server-computed total to paise
            currency: 'INR',
            receipt: `rcpt_${Date.now()}_${crypto.randomInt(100, 999)}`,
            notes: {
                courseId: cleanCourseId,
                courseTitle: targetItem.title,
                couponCode: normalizedCouponCode,
                basePrice: String(targetItem.price),
                discountAmount: String(discountAmount),
                finalAmount: String(authoritativeAmount),
                studentId: req.user?._id?.toString() || 'guest'
            }
        };
        // Atomically reserve coupon slot BEFORE creating Razorpay order (prevents concurrent over-redemption)
        const effectiveEmail = (studentEmail || req.user?.email || '').trim().toLowerCase() || undefined;
        let couponReservedAtomically = false;
        const reservationOrderRef = `resv_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
        if (normalizedCouponCode && mongoose.connection.readyState === 1) {
            const now = new Date();
            const reservedCoupon = await Coupon.findOneAndUpdate({
                code: normalizedCouponCode,
                isActive: true,
                $and: [
                    { $or: [{ expiryDate: { $exists: false } }, { expiryDate: null }, { expiryDate: { $gt: now } }] },
                    { $or: [{ usageLimit: { $lte: 0 } }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }] }
                ]
            }, { $inc: { usedCount: 1 } }, { returnDocument: 'after' });
            if (!reservedCoupon) {
                res.status(409).json({
                    success: false,
                    message: 'This coupon has expired or reached its maximum redemption limit.'
                });
                return;
            }
            couponReservedAtomically = true;
            reservedCouponId = reservedCoupon._id;
            try {
                await CouponRedemption.create({
                    couponId: reservedCoupon._id,
                    couponCode: normalizedCouponCode,
                    userId: req.user?._id,
                    studentEmail: effectiveEmail,
                    orderId: reservationOrderRef,
                    courseId: cleanCourseId,
                    discountAmount,
                    status: 'RESERVED'
                });
            }
            catch (redemptionErr) {
                await Coupon.findOneAndUpdate({ _id: reservedCoupon._id, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } }).catch(() => { });
                if (redemptionErr?.code === 11000) {
                    res.status(409).json({
                        success: false,
                        message: 'You have already redeemed or reserved this coupon code.'
                    });
                    return;
                }
                throw redemptionErr;
            }
        }
        const releaseCouponReservation = async () => {
            if (!couponReservedAtomically)
                return;
            await CouponRedemption.findOneAndUpdate({ orderId: reservationOrderRef, status: 'RESERVED' }, { $set: { status: 'RELEASED' } }).catch(() => { });
            if (reservedCouponId) {
                await Coupon.findOneAndUpdate({ _id: reservedCouponId, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } }).catch(() => { });
            }
        };
        let order;
        try {
            order = await razorpayInstance.orders.create(options);
        }
        catch (rzpErr) {
            await releaseCouponReservation();
            logger.error({ err: rzpErr.error?.description || rzpErr.message }, '[Razorpay Order Creation Failed]');
            res.status(502).json({
                success: false,
                message: 'Failed to create payment order with payment gateway',
                error: rzpErr.error?.description || rzpErr.message
            });
            return;
        }
        if (couponReservedAtomically && order?.id) {
            await CouponRedemption.findOneAndUpdate({ orderId: reservationOrderRef }, { $set: { orderId: order.id } }).catch(() => { });
        }
        // Persist order in MongoDB (fail fast if persistence fails so paid orders are never orphaned)
        const cleanContact = studentPhone ? studentPhone.toString().replace(/\D/g, '').slice(-10) : '';
        const validPhone = cleanContact.length === 10 && cleanContact !== '8287384970' ? cleanContact : undefined;
        const cleanTenDigit = (val) => {
            const digits = val ? String(val).replace(/\D/g, '').slice(-10) : '';
            return digits.length === 10 ? digits : undefined;
        };
        const sanitizedParent = parentDetails && typeof parentDetails === 'object'
            ? {
                relation: parentDetails.parentRelation ? String(parentDetails.parentRelation).trim() : undefined,
                name: parentDetails.guardianName ? String(parentDetails.guardianName).trim() : undefined,
                phone: cleanTenDigit(parentDetails.parentPhone),
                altPhone: cleanTenDigit(parentDetails.parentAltPhone),
                email: parentDetails.parentEmail ? String(parentDetails.parentEmail).trim().toLowerCase() : undefined
            }
            : undefined;
        const rawAddr = studentMeta?.address;
        const sanitizedAddress = rawAddr && typeof rawAddr === 'object'
            ? {
                houseNo: rawAddr.houseNo ? String(rawAddr.houseNo).trim() : undefined,
                area: rawAddr.area ? String(rawAddr.area).trim() : undefined,
                city: rawAddr.city ? String(rawAddr.city).trim() : undefined,
                state: rawAddr.state ? String(rawAddr.state).trim() : undefined,
                pincode: rawAddr.pincode ? String(rawAddr.pincode).replace(/\D/g, '').slice(0, 6) : undefined
            }
            : undefined;
        await Order.create({
            orderId: order.id,
            userId: req.user?._id,
            studentName: studentName || req.user?.name || 'Student Aspirant',
            studentEmail: studentEmail || req.user?.email || 'student@dkacademy.com',
            studentPhone: validPhone || req.user?.phone,
            parentDetails: sanitizedParent,
            address: sanitizedAddress,
            courseId: cleanCourseId,
            courseTitle: targetItem.title,
            quantity: parsedQuantity,
            amount: authoritativeAmount,
            currency: 'INR',
            status: 'PENDING',
            paymentGateway: 'Razorpay',
            notes: {
                ...options.notes,
                ...(sanitizedParent?.name ? { parentRelation: sanitizedParent.relation, parentName: sanitizedParent.name, parentPhone: sanitizedParent.phone } : {}),
                ...(sanitizedAddress?.city ? { city: sanitizedAddress.city, state: sanitizedAddress.state } : {})
            }
        });
        // Synchronize student phone, parent details, and address to student user record
        const userUpdates = {};
        if (validPhone && (!req.user?.phone || req.user.phone.includes('8287384970'))) {
            userUpdates.phone = validPhone;
        }
        if (sanitizedParent?.relation)
            userUpdates.parentRelation = sanitizedParent.relation;
        if (sanitizedParent?.name)
            userUpdates.parentName = sanitizedParent.name;
        if (sanitizedParent?.phone)
            userUpdates.parentPhone = sanitizedParent.phone;
        if (sanitizedParent?.altPhone)
            userUpdates.parentAltPhone = sanitizedParent.altPhone;
        if (sanitizedParent?.email)
            userUpdates.parentEmail = sanitizedParent.email;
        if (studentMeta?.gender)
            userUpdates.gender = String(studentMeta.gender).trim();
        if (studentMeta?.dob)
            userUpdates.dob = String(studentMeta.dob).trim();
        if (studentMeta?.targetExam)
            userUpdates.targetExam = String(studentMeta.targetExam).trim();
        if (sanitizedAddress) {
            userUpdates.address = sanitizedAddress;
            if (sanitizedAddress.city)
                userUpdates.city = sanitizedAddress.city;
            if (sanitizedAddress.state)
                userUpdates.state = sanitizedAddress.state;
        }
        // Security (C-08): Only update the authenticated caller's own User profile (never overwrite arbitrary users by unauthenticated studentEmail)
        if (Object.keys(userUpdates).length > 0 && req.user?._id) {
            if (userUpdates.phone)
                req.user.phone = userUpdates.phone;
            User.findByIdAndUpdate(req.user._id, { $set: userUpdates }).catch(() => { });
        }
        res.status(200).json({
            success: true,
            order,
            key: env.RAZORPAY_KEY_ID
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const verifyPayment = async (req, res) => {
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature, courseId } = req.body;
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            res.status(400).json({
                success: false,
                message: 'Missing required payment verification parameters'
            });
            return;
        }
        const secret = env.RAZORPAY_KEY_SECRET;
        const body = `${razorpay_order_id}|${razorpay_payment_id}`;
        const expectedSignature = crypto
            .createHmac('sha256', secret)
            .update(body)
            .digest('hex');
        const expectedBuf = Buffer.from(expectedSignature, 'utf8');
        const receivedBuf = Buffer.from(String(razorpay_signature), 'utf8');
        // Timing-safe comparison prevents timing attacks on HMAC signatures
        if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
            res.status(400).json({ success: false, message: 'Invalid payment signature' });
            return;
        }
        // Confirm the order exists in the DB and belongs to req.user (if user is authenticated)
        const existingOrder = await Order.findOne({ orderId: razorpay_order_id });
        if (!existingOrder) {
            res.status(404).json({ success: false, message: 'Order record not found in system' });
            return;
        }
        if (existingOrder.status === 'REFUNDED' || existingOrder.status === 'FAILED') {
            res.status(400).json({
                success: false,
                message: `Order is in "${existingOrder.status}" state and cannot be verified for enrollment.`
            });
            return;
        }
        if (Number(existingOrder.amount || 0) <= 0) {
            res.status(400).json({
                success: false,
                message: 'Invalid order amount for payment verification.'
            });
            return;
        }
        if (existingOrder.userId) {
            if (!req.user || existingOrder.userId.toString() !== req.user._id.toString()) {
                res.status(403).json({
                    success: false,
                    message: 'Security violation: Order belongs to a different student account'
                });
                return;
            }
        }
        // Validate courseId match BEFORE any order transition or fulfillment
        if (courseId && existingOrder.courseId && existingOrder.courseId !== 'general' && existingOrder.courseId !== courseId) {
            res.status(400).json({
                success: false,
                message: 'Security violation: Course ID does not match order record'
            });
            return;
        }
        // Idempotent fast-path: if already verified with the same paymentId, return 200 without re-fulfilling
        if (existingOrder.status === 'SUCCESS') {
            if (existingOrder.paymentId && existingOrder.paymentId !== razorpay_payment_id) {
                res.status(409).json({
                    success: false,
                    message: 'Order is already paid with a different payment reference.'
                });
                return;
            }
            res.status(200).json({
                success: true,
                message: 'Payment already verified and enrollment confirmed (idempotent)',
                paymentId: existingOrder.paymentId || razorpay_payment_id,
                order: existingOrder
            });
            return;
        }
        // Direct backend verification with Razorpay Payment Provider API (never mark paid on signature alone)
        let providerPayment;
        try {
            providerPayment = await razorpayInstance.payments.fetch(String(razorpay_payment_id));
        }
        catch (providerErr) {
            res.status(502).json({
                success: false,
                message: 'Unable to verify payment status with payment provider. Please retry.',
                error: providerErr?.error?.description || providerErr?.message
            });
            return;
        }
        if (!providerPayment || providerPayment.id !== razorpay_payment_id) {
            res.status(400).json({
                success: false,
                message: 'Payment record not found with payment provider.'
            });
            return;
        }
        if (providerPayment.order_id && providerPayment.order_id !== razorpay_order_id) {
            res.status(400).json({
                success: false,
                message: 'Payment order_id mismatch with payment provider.'
            });
            return;
        }
        if (String(providerPayment.status || '').toLowerCase() !== 'captured') {
            res.status(402).json({
                success: false,
                message: `Payment is not confirmed yet (provider status: ${providerPayment.status || 'unknown'}). Order will not be fulfilled until payment is captured.`
            });
            return;
        }
        const expectedPaise = Math.round(Number(existingOrder.amount || 0) * 100);
        const providerPaise = Number(providerPayment.amount);
        const expectedCurrency = String(existingOrder.currency || 'INR').toUpperCase();
        const providerCurrency = String(providerPayment.currency || '').toUpperCase();
        if (!Number.isFinite(providerPaise) ||
            providerPaise <= 0 ||
            providerPaise < expectedPaise - 100 ||
            providerCurrency !== expectedCurrency) {
            res.status(400).json({
                success: false,
                message: `Payment amount or currency mismatch with provider (expected ${expectedPaise} ${expectedCurrency}, got ${providerPaise} ${providerCurrency}).`
            });
            return;
        }
        // Execute Order transition, Coupon finalization, User enrollment, and Course count increment atomically
        const { becameSuccessInThisCall, currentOrder, targetCourseId } = await runInPaymentTransaction(async (session) => {
            const sessionOpt = session ? { session } : {};
            // 1. Atomically transition Order status in MongoDB (only after provider confirmation)
            const transitionResult = await Order.findOneAndUpdate({ orderId: razorpay_order_id, status: { $in: ['PENDING'] } }, {
                $set: {
                    status: 'SUCCESS',
                    paymentId: razorpay_payment_id,
                    signature: razorpay_signature
                }
            }, { returnDocument: 'after', ...sessionOpt });
            const transitioned = Boolean(transitionResult);
            const orderQuery = Order.findOne({ orderId: razorpay_order_id });
            const orderDoc = transitionResult ||
                (await (session && typeof orderQuery?.session === 'function'
                    ? orderQuery.session(session)
                    : orderQuery)) ||
                existingOrder;
            const resolvedCourseId = orderDoc.courseId || courseId;
            const resolvedUserId = req.user?._id || orderDoc.userId;
            if (transitioned && orderDoc.notes?.couponCode) {
                const codeUpper = String(orderDoc.notes.couponCode).trim().toUpperCase();
                const updatedRedemption = await CouponRedemption.findOneAndUpdate({ orderId: razorpay_order_id, couponCode: codeUpper }, { $set: { status: 'REDEEMED' } }, { returnDocument: 'after', ...sessionOpt });
                if (!updatedRedemption) {
                    const now = new Date();
                    await Coupon.findOneAndUpdate({
                        code: codeUpper,
                        isActive: true,
                        $and: [
                            { $or: [{ expiryDate: { $exists: false } }, { expiryDate: null }, { expiryDate: { $gt: now } }] },
                            { $or: [{ usageLimit: { $lte: 0 } }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }] }
                        ]
                    }, { $inc: { usedCount: 1 } }, { ...sessionOpt });
                }
            }
            if (transitioned && resolvedCourseId && resolvedUserId) {
                const isMockStudent = req.user &&
                    typeof req.user.save === 'function' &&
                    typeof req.user.$session !== 'function';
                const studentToEnroll = isMockStudent
                    ? req.user
                    : await (session
                        ? User.findById(resolvedUserId).session(session)
                        : User.findById(resolvedUserId));
                if (studentToEnroll) {
                    // Synchronize student's verified contact number & parent/address details from checkout order
                    if ((!studentToEnroll.phone || studentToEnroll.phone.includes('8287384970')) && orderDoc.studentPhone) {
                        const cleanPhone = orderDoc.studentPhone.toString().replace(/\D/g, '').slice(-10);
                        if (cleanPhone.length === 10 && cleanPhone !== '8287384970') {
                            studentToEnroll.phone = cleanPhone;
                        }
                    }
                    if (orderDoc.parentDetails) {
                        if (orderDoc.parentDetails.relation)
                            studentToEnroll.parentRelation = orderDoc.parentDetails.relation;
                        if (orderDoc.parentDetails.name)
                            studentToEnroll.parentName = orderDoc.parentDetails.name;
                        if (orderDoc.parentDetails.phone)
                            studentToEnroll.parentPhone = orderDoc.parentDetails.phone;
                        if (orderDoc.parentDetails.altPhone)
                            studentToEnroll.parentAltPhone = orderDoc.parentDetails.altPhone;
                        if (orderDoc.parentDetails.email)
                            studentToEnroll.parentEmail = orderDoc.parentDetails.email;
                    }
                    if (orderDoc.address) {
                        studentToEnroll.address = orderDoc.address;
                        if (orderDoc.address.city)
                            studentToEnroll.city = orderDoc.address.city;
                        if (orderDoc.address.state)
                            studentToEnroll.state = orderDoc.address.state;
                    }
                    const courses = studentToEnroll.enrolledCourses || [];
                    if (!courses.map((c) => c.toString()).includes(resolvedCourseId.toString())) {
                        courses.push(resolvedCourseId);
                        studentToEnroll.enrolledCourses = courses;
                    }
                    if (session && !isMockStudent) {
                        await studentToEnroll.save({ session });
                    }
                    else {
                        await studentToEnroll.save();
                    }
                }
                // Increment course enrolment count safely
                const courseFilter = {};
                if (mongoose.Types.ObjectId.isValid(resolvedCourseId)) {
                    courseFilter._id = resolvedCourseId;
                }
                else {
                    courseFilter.slug = resolvedCourseId;
                }
                const updatedCourse = await Course.findOneAndUpdate(courseFilter, { $inc: { enrolmentCount: 1 } }, { ...sessionOpt });
                // Also grant access on DppPyq.unlockedStudents if this order is for a PYQ/DPP set (skip when course matched or DB disconnected)
                if (!updatedCourse && mongoose.connection.readyState === 1) {
                    const dppFilter = mongoose.Types.ObjectId.isValid(resolvedCourseId)
                        ? { $or: [{ _id: resolvedCourseId }, { id: resolvedCourseId }, { slug: resolvedCourseId }] }
                        : { $or: [{ id: resolvedCourseId }, { slug: resolvedCourseId }] };
                    await DppPyq.findOneAndUpdate(dppFilter, { $addToSet: { unlockedStudents: String(resolvedUserId) } }, { ...sessionOpt });
                }
            }
            return {
                becameSuccessInThisCall: transitioned,
                currentOrder: orderDoc,
                targetCourseId: resolvedCourseId
            };
        });
        if (becameSuccessInThisCall && req.user && targetCourseId) {
            const existingCourses = req.user.enrolledCourses || [];
            if (!existingCourses.map((c) => c.toString()).includes(targetCourseId.toString())) {
                existingCourses.push(targetCourseId);
                req.user.enrolledCourses = existingCourses;
            }
        }
        // 3. Broadcast real-time payment success via WebSockets only AFTER transaction commit
        if (becameSuccessInThisCall) {
            await Promise.all([invalidateAnalyticsCache(), invalidateDppPyqCache()]);
            broadcastPaymentSuccess({
                orderId: razorpay_order_id,
                paymentId: razorpay_payment_id,
                courseId: targetCourseId,
                studentName: currentOrder.studentName || req.user?.name || 'Enrolled Student',
                studentEmail: currentOrder.studentEmail || req.user?.email || 'student@dkacademy.com',
                amount: currentOrder.amount || 0,
                status: 'SUCCESS',
                timestamp: Date.now()
            });
            if (targetCourseId) {
                broadcastCMSUpdated('courses', targetCourseId);
            }
        }
        res.status(200).json({
            success: true,
            message: 'Payment verified and enrollment confirmed',
            paymentId: razorpay_payment_id,
            order: currentOrder
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[VerifyPayment Error]');
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Server-side 100%-Off Coupon / Free Item Enrollment Endpoint
 * Strictly requires authenticated user and verifies item price & coupon discount server-side.
 * Never trusts client-supplied price or discount amounts.
 */
export const freeEnroll = async (req, res) => {
    try {
        if (!req.user?._id) {
            res.status(401).json({ success: false, message: 'Authentication required to enroll.' });
            return;
        }
        const { courseId, couponCode, studentName, studentEmail, studentPhone } = req.body;
        const cleanCourseId = String(courseId || '').trim();
        if (!cleanCourseId || cleanCourseId.toLowerCase() === 'general') {
            res.status(400).json({
                success: false,
                message: 'A valid course, test series, or PYQ/DPP identifier is required.'
            });
            return;
        }
        // 1. Authoritative lookup across Course, TestSeries, and DppPyq
        const isOid = mongoose.isValidObjectId(cleanCourseId);
        let itemType = null;
        let targetItem = null;
        const course = await Course.findOne({
            $or: [...(isOid ? [{ _id: cleanCourseId }] : []), { slug: cleanCourseId }]
        });
        if (course) {
            if (course.isPublished === false || String(course.status || '').toLowerCase() === 'draft') {
                res.status(400).json({ success: false, message: 'This course is not currently open for enrollment.' });
                return;
            }
            itemType = 'course';
            targetItem = {
                _id: String(course._id),
                slug: course.slug,
                title: course.title,
                price: Number(course.price || 0),
                isFreeItem: Number(course.price || 0) <= 0 || course.isFree === true,
                couponEligible: course.pricingConfig?.couponEligible !== false
            };
        }
        else {
            const test = await TestSeries.findOne({
                $or: [...(isOid ? [{ _id: cleanCourseId }] : []), { id: cleanCourseId }, { slug: cleanCourseId }]
            });
            if (test) {
                if (test.isPublished === false || String(test.status || '').toLowerCase() === 'draft') {
                    res.status(400).json({ success: false, message: 'This test series is not currently open for enrollment.' });
                    return;
                }
                itemType = 'test_series';
                targetItem = {
                    _id: String(test._id),
                    slug: test.slug,
                    id: test.id,
                    title: test.title,
                    price: Number(test.price || 0),
                    isFreeItem: Number(test.price || 0) <= 0 || test.isFree === true,
                    couponEligible: true
                };
            }
            else {
                const dppPyq = await DppPyq.findOne({
                    $or: [...(isOid ? [{ _id: cleanCourseId }] : []), { id: cleanCourseId }, { slug: cleanCourseId }]
                });
                if (dppPyq) {
                    const dppStatus = String(dppPyq.status || '').toLowerCase();
                    if (dppStatus === 'draft' || dppStatus === 'scheduled' || dppStatus === 'archived') {
                        res.status(400).json({ success: false, message: 'This PYQ/DPP set is not currently open for enrollment.' });
                        return;
                    }
                    const isPaidSet = dppPyq.isFree === false || String(dppPyq.accessMode || '').toLowerCase() === 'paid';
                    itemType = 'dpp_pyq';
                    targetItem = {
                        _id: String(dppPyq._id),
                        slug: dppPyq.slug,
                        id: dppPyq.id,
                        title: dppPyq.title,
                        price: isPaidSet ? Number(dppPyq.price || 0) : 0,
                        isFreeItem: !isPaidSet || Number(dppPyq.price || 0) <= 0,
                        couponEligible: true
                    };
                }
            }
        }
        if (!targetItem || !itemType) {
            res.status(404).json({
                success: false,
                message: `Requested course, test series, or PYQ/DPP set ("${cleanCourseId}") was not found.`
            });
            return;
        }
        const candidateIds = [cleanCourseId, targetItem._id, targetItem.slug, targetItem.id].filter(Boolean);
        const userIdStr = req.user._id.toString();
        // 2. Check if already enrolled (idempotent return — avoids double-consuming coupon or inflating counts)
        const existingEnrolled = Array.isArray(req.user.enrolledCourses) ? req.user.enrolledCourses : [];
        const alreadyEnrolled = existingEnrolled.some((c) => {
            const cId = typeof c === 'string' ? c : c?.courseId || c?.id || String(c);
            return candidateIds.includes(cId);
        });
        if (alreadyEnrolled) {
            res.status(200).json({
                success: true,
                alreadyEnrolled: true,
                message: `You are already enrolled in "${targetItem.title}".`,
                itemType,
                courseId: cleanCourseId
            });
            return;
        }
        // 3. Validate coupon if item is paid
        const normalizedCouponCode = couponCode ? String(couponCode).trim().toUpperCase() : '';
        let discountAmount = 0;
        let finalAmount = targetItem.isFreeItem ? 0 : targetItem.price;
        let validatedCouponId = null;
        if (!targetItem.isFreeItem) {
            if (!normalizedCouponCode) {
                res.status(400).json({
                    success: false,
                    message: `This item costs ₹${targetItem.price}. Please apply a 100%-off coupon code or complete payment via Razorpay.`
                });
                return;
            }
            if (!targetItem.couponEligible) {
                res.status(400).json({ success: false, message: 'Coupons are not eligible for this item.' });
                return;
            }
            const coupon = await Coupon.findOne({ code: normalizedCouponCode, isActive: true });
            if (!coupon) {
                res.status(400).json({ success: false, message: 'Invalid or inactive coupon code.' });
                return;
            }
            const now = new Date();
            if (coupon.expiryDate && new Date(coupon.expiryDate) <= now) {
                res.status(400).json({ success: false, message: 'This coupon code has expired.' });
                return;
            }
            if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
                res.status(400).json({ success: false, message: 'This coupon has reached its maximum redemption limit.' });
                return;
            }
            if (coupon.minCoursePrice && targetItem.price < coupon.minCoursePrice) {
                res.status(400).json({
                    success: false,
                    message: `This coupon requires a minimum price of ₹${coupon.minCoursePrice}.`
                });
                return;
            }
            const applicableList = Array.isArray(coupon.applicableCourses)
                ? coupon.applicableCourses.map((c) => String(c).trim()).filter(Boolean)
                : [];
            const isApplicable = applicableList.length === 0 ||
                applicableList.includes('ALL') ||
                candidateIds.some((cid) => applicableList.includes(cid));
            if (!isApplicable) {
                res.status(400).json({ success: false, message: 'This coupon is not applicable to the selected item.' });
                return;
            }
            if (coupon.discountType === 'percent') {
                discountAmount = Math.round((targetItem.price * coupon.discountValue) / 100);
                if (coupon.maxDiscountAmount) {
                    discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
                }
            }
            else {
                discountAmount = Math.min(coupon.discountValue, targetItem.price);
            }
            finalAmount = Math.max(0, Math.round((targetItem.price - discountAmount) * 100) / 100);
            if (finalAmount > 0) {
                res.status(400).json({
                    success: false,
                    message: `Coupon "${normalizedCouponCode}" leaves a payable balance of ₹${finalAmount}. Please complete payment via Razorpay.`
                });
                return;
            }
            validatedCouponId = coupon._id;
        }
        // 4. Atomically consume coupon (if used), create ₹0 Order, enroll User, and update item state
        const orderId = `ord_free_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const effectiveEmail = (studentEmail || req.user.email || '').trim().toLowerCase() || 'student@dkacademy.com';
        const effectivePhoneRaw = studentPhone ? String(studentPhone).replace(/\D/g, '').slice(-10) : '';
        const effectivePhone = effectivePhoneRaw.length === 10 ? effectivePhoneRaw : req.user.phone;
        const enrollKey = targetItem.slug || targetItem.id || targetItem._id;
        let createdOrder = null;
        try {
            createdOrder = await runInPaymentTransaction(async (session) => {
                const sessionOpt = session ? { session } : {};
                if (validatedCouponId && normalizedCouponCode) {
                    const now = new Date();
                    const consumed = await Coupon.findOneAndUpdate({
                        _id: validatedCouponId,
                        isActive: true,
                        $and: [
                            { $or: [{ expiryDate: { $exists: false } }, { expiryDate: null }, { expiryDate: { $gt: now } }] },
                            { $or: [{ usageLimit: { $lte: 0 } }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }] }
                        ]
                    }, { $inc: { usedCount: 1 } }, { returnDocument: 'after', ...sessionOpt });
                    if (!consumed) {
                        const limitErr = new Error('This coupon has expired or reached its maximum redemption limit.');
                        limitErr.statusCode = 409;
                        throw limitErr;
                    }
                    await CouponRedemption.create([
                        {
                            couponId: validatedCouponId,
                            couponCode: normalizedCouponCode,
                            userId: req.user._id,
                            studentEmail: effectiveEmail,
                            orderId,
                            courseId: enrollKey,
                            discountAmount,
                            status: 'REDEEMED'
                        }
                    ], sessionOpt);
                }
                const orderDocs = await Order.create([
                    {
                        orderId,
                        paymentId: `free_${orderId}`,
                        userId: req.user._id,
                        studentName: studentName || req.user.name || 'Student Aspirant',
                        studentEmail: effectiveEmail,
                        studentPhone: effectivePhone,
                        courseId: enrollKey,
                        courseTitle: targetItem.title,
                        quantity: 1,
                        amount: 0,
                        currency: 'INR',
                        status: 'SUCCESS',
                        paymentGateway: 'Direct',
                        notes: {
                            freeEnroll: true,
                            itemType,
                            originalPrice: targetItem.price,
                            discountAmount,
                            couponCode: normalizedCouponCode || undefined
                        }
                    }
                ], sessionOpt);
                await User.findByIdAndUpdate(req.user._id, { $addToSet: { enrolledCourses: enrollKey } }, { ...sessionOpt });
                if (itemType === 'course') {
                    await Course.findByIdAndUpdate(targetItem._id, { $inc: { enrolmentCount: 1 } }, { ...sessionOpt });
                }
                else if (itemType === 'dpp_pyq') {
                    await DppPyq.findByIdAndUpdate(targetItem._id, { $addToSet: { unlockedStudents: userIdStr } }, { ...sessionOpt });
                }
                return orderDocs[0];
            });
        }
        catch (txErr) {
            if (txErr?.code === 11000) {
                res.status(409).json({
                    success: false,
                    message: 'You have already redeemed this coupon code.'
                });
                return;
            }
            if (txErr?.statusCode === 409) {
                res.status(409).json({ success: false, message: txErr.message });
                return;
            }
            throw txErr;
        }
        await Promise.all([invalidateAnalyticsCache(), invalidateDppPyqCache()]);
        broadcastPaymentSuccess({
            orderId,
            paymentId: `free_${orderId}`,
            courseId: enrollKey,
            studentName: createdOrder?.studentName || req.user.name || 'Enrolled Student',
            studentEmail: effectiveEmail,
            amount: 0,
            status: 'SUCCESS',
            timestamp: Date.now()
        });
        if (itemType === 'course') {
            broadcastCMSUpdated('courses', enrollKey);
        }
        res.status(200).json({
            success: true,
            message: `Successfully enrolled in "${targetItem.title}"!`,
            itemType,
            courseId: enrollKey,
            order: createdOrder
        });
    }
    catch (error) {
        logger.error({ err: error?.message || error }, '[FreeEnroll Error]');
        res.status(500).json({ success: false, message: error?.message || 'Failed to complete free enrollment.' });
    }
};
// In-memory bounded cache for fast deduplication + fallback
const processedWebhookEvents = new Set();
/**
 * Razorpay Webhook Handler
 * Verifies X-Razorpay-Signature using RAZORPAY_WEBHOOK_SECRET against raw request body
 * Enforces idempotency via WebhookEvent collection and memory cache
 */
export const handleRazorpayWebhook = async (req, res) => {
    try {
        const signature = req.headers['x-razorpay-signature'];
        if (!signature) {
            res.status(400).json({ success: false, message: 'Missing X-Razorpay-Signature header' });
            return;
        }
        const secret = env.RAZORPAY_WEBHOOK_SECRET;
        const rawBody = Buffer.isBuffer(req.body)
            ? req.body
            : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body), 'utf8');
        const expectedSignature = crypto
            .createHmac('sha256', secret)
            .update(rawBody)
            .digest('hex');
        const expectedBuf = Buffer.from(expectedSignature, 'utf8');
        const receivedBuf = Buffer.from(signature, 'utf8');
        if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
            res.status(400).json({ success: false, message: 'Invalid webhook signature' });
            return;
        }
        // Safe payload parse
        const payload = JSON.parse(rawBody.toString('utf8'));
        const eventId = req.headers['x-razorpay-event-id'] || payload.event_id || payload.id;
        let claimedWebhookInDb = false;
        if (eventId) {
            if (processedWebhookEvents.has(eventId)) {
                res.status(200).json({ success: true, message: 'Event already processed (idempotent)' });
                return;
            }
            if (mongoose.connection.readyState === 1) {
                try {
                    await WebhookEvent.create({
                        eventId,
                        eventType: payload.event || 'unknown',
                        payload
                    });
                    claimedWebhookInDb = true;
                }
                catch (dupErr) {
                    if (dupErr?.code === 11000) {
                        processedWebhookEvents.add(eventId);
                        res.status(200).json({ success: true, message: 'Event already processed (idempotent)' });
                        return;
                    }
                    throw dupErr;
                }
            }
            processedWebhookEvents.add(eventId);
            if (processedWebhookEvents.size > 10000) {
                const oldest = processedWebhookEvents.values().next().value;
                if (oldest)
                    processedWebhookEvents.delete(oldest);
            }
        }
        try {
            // Process event types if DB is ready
            if ((payload.event === 'order.paid' || payload.event === 'payment.captured') && mongoose.connection.readyState === 1) {
                const paymentEntity = payload.payload?.payment?.entity;
                const orderId = paymentEntity?.order_id;
                const paymentId = paymentEntity?.id;
                if (orderId) {
                    const paymentStatus = String(paymentEntity?.status || '').toLowerCase();
                    if (paymentStatus && paymentStatus !== 'captured') {
                        res.status(200).json({
                            success: true,
                            message: `Ignored non-captured payment status (${paymentStatus}) for order ${orderId}`
                        });
                        return;
                    }
                    const existingOrder = await Order.findOne({ orderId }).lean();
                    if (!existingOrder) {
                        res.status(200).json({ success: true, message: 'Webhook acknowledged: unknown order ignored' });
                        return;
                    }
                    if (existingOrder.status === 'REFUNDED') {
                        res.status(200).json({ success: true, message: 'Order already refunded; ignoring captured event' });
                        return;
                    }
                    const paidPaise = Number(paymentEntity?.amount);
                    const expectedPaise = Math.round(Number(existingOrder.amount || 0) * 100);
                    const paidCurrency = String(paymentEntity?.currency || '').toUpperCase();
                    const expectedCurrency = String(existingOrder.currency || 'INR').toUpperCase();
                    if (expectedPaise > 0 &&
                        (!Number.isFinite(paidPaise) ||
                            paidPaise <= 0 ||
                            paidPaise < expectedPaise - 100 ||
                            paidCurrency !== expectedCurrency)) {
                        logger.error({ orderId, expectedPaise, expectedCurrency, paidPaise, paidCurrency }, '[Webhook Security] Amount/currency mismatch');
                        res.status(400).json({ success: false, message: 'Webhook payment amount or currency mismatch' });
                        return;
                    }
                    await runInPaymentTransaction(async (session) => {
                        const sessionOpt = session ? { session } : {};
                        const transitionResult = await Order.findOneAndUpdate({ orderId, status: { $in: ['PENDING', 'FAILED'] } }, {
                            $set: {
                                status: 'SUCCESS',
                                ...(paymentId ? { paymentId } : {})
                            }
                        }, { returnDocument: 'after', ...sessionOpt });
                        const order = transitionResult ||
                            (await (session ? Order.findOne({ orderId }).session(session) : Order.findOne({ orderId })));
                        // Only finalize coupon redemption if this webhook call successfully transitioned the order to SUCCESS
                        if (transitionResult && order?.notes?.couponCode) {
                            const codeUpper = String(order.notes.couponCode).trim().toUpperCase();
                            const updatedRedemption = await CouponRedemption.findOneAndUpdate({ orderId, couponCode: codeUpper }, { $set: { status: 'REDEEMED' } }, { returnDocument: 'after', ...sessionOpt });
                            if (!updatedRedemption) {
                                const now = new Date();
                                await Coupon.findOneAndUpdate({
                                    code: codeUpper,
                                    isActive: true,
                                    $and: [
                                        { $or: [{ expiryDate: { $exists: false } }, { expiryDate: null }, { expiryDate: { $gt: now } }] },
                                        { $or: [{ usageLimit: { $lte: 0 } }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }] }
                                    ]
                                }, { $inc: { usedCount: 1 } }, { ...sessionOpt });
                            }
                        }
                        if (transitionResult && order?.userId && order?.courseId) {
                            await User.findByIdAndUpdate(order.userId, {
                                $addToSet: { enrolledCourses: order.courseId }
                            }, { ...sessionOpt });
                            const courseFilter = {};
                            if (mongoose.Types.ObjectId.isValid(order.courseId)) {
                                courseFilter._id = order.courseId;
                            }
                            else {
                                courseFilter.slug = order.courseId;
                            }
                            const updatedCourse = await Course.findOneAndUpdate(courseFilter, { $inc: { enrolmentCount: 1 } }, { ...sessionOpt });
                            if (!updatedCourse && mongoose.connection.readyState === 1) {
                                const dppFilter = mongoose.Types.ObjectId.isValid(order.courseId)
                                    ? { $or: [{ _id: order.courseId }, { id: order.courseId }, { slug: order.courseId }] }
                                    : { $or: [{ id: order.courseId }, { slug: order.courseId }] };
                                await DppPyq.findOneAndUpdate(dppFilter, { $addToSet: { unlockedStudents: String(order.userId) } }, { ...sessionOpt });
                            }
                        }
                    });
                }
            }
            else if (payload.event === 'payment.failed' && mongoose.connection.readyState === 1) {
                const paymentEntity = payload.payload?.payment?.entity;
                const orderId = paymentEntity?.order_id;
                if (orderId) {
                    await runInPaymentTransaction(async (session) => {
                        const sessionOpt = session ? { session } : {};
                        await Order.findOneAndUpdate({ orderId, status: { $ne: 'SUCCESS' } }, { $set: { status: 'FAILED' } }, { ...sessionOpt });
                        const released = await CouponRedemption.findOneAndUpdate({ orderId, status: 'RESERVED' }, { $set: { status: 'RELEASED' } }, { ...sessionOpt });
                        if (released?.couponId) {
                            await Coupon.findOneAndUpdate({ _id: released.couponId, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } }, { ...sessionOpt });
                        }
                    });
                }
            }
            else if ((payload.event === 'refund.processed' || payload.event === 'refund.created') && mongoose.connection.readyState === 1) {
                const refundEntity = payload.payload?.refund?.entity;
                const paymentId = refundEntity?.payment_id;
                if (paymentId) {
                    await runInPaymentTransaction(async (session) => {
                        const sessionOpt = session ? { session } : {};
                        // Atomic transition to REFUNDED to prevent race conditions across duplicate/parallel webhook deliveries
                        const transitionResult = await Order.findOneAndUpdate({ paymentId, status: { $ne: 'REFUNDED' } }, {
                            $set: {
                                status: 'REFUNDED',
                                refundAmount: Number(refundEntity?.amount ? refundEntity.amount / 100 : 0)
                            }
                        }, { returnDocument: 'after', ...sessionOpt });
                        if (transitionResult) {
                            const order = transitionResult;
                            if (order.courseId) {
                                if (order.userId) {
                                    // Safety: Check if student has OTHER active successful orders for this exact course
                                    const otherOrdersQuery = Order.countDocuments({
                                        userId: order.userId,
                                        courseId: order.courseId,
                                        status: 'SUCCESS',
                                        _id: { $ne: order._id }
                                    });
                                    const otherOrders = await (session && typeof otherOrdersQuery?.session === 'function'
                                        ? otherOrdersQuery.session(session)
                                        : otherOrdersQuery);
                                    // Only revoke course access if no other active paid orders grant it
                                    if (otherOrders === 0) {
                                        await User.findByIdAndUpdate(order.userId, {
                                            $pull: { enrolledCourses: order.courseId }
                                        }, { ...sessionOpt });
                                        const dppFilter = mongoose.Types.ObjectId.isValid(order.courseId)
                                            ? { $or: [{ _id: order.courseId }, { id: order.courseId }, { slug: order.courseId }] }
                                            : { $or: [{ id: order.courseId }, { slug: order.courseId }] };
                                        await DppPyq.findOneAndUpdate(dppFilter, { $pull: { unlockedStudents: String(order.userId) } }, { ...sessionOpt });
                                    }
                                }
                                // Decrement course enrolmentCount ONLY if > 0 (prevents negative counts)
                                const courseFilter = { enrolmentCount: { $gt: 0 } };
                                if (mongoose.Types.ObjectId.isValid(order.courseId)) {
                                    courseFilter._id = order.courseId;
                                }
                                else {
                                    courseFilter.slug = order.courseId;
                                }
                                await Course.findOneAndUpdate(courseFilter, { $inc: { enrolmentCount: -1 } }, { ...sessionOpt });
                            }
                        }
                    });
                }
            }
        }
        catch (processErr) {
            // Roll back idempotency claim on transient DB failure so Razorpay retries can succeed
            if (eventId) {
                processedWebhookEvents.delete(eventId);
                if (claimedWebhookInDb && mongoose.connection.readyState === 1) {
                    await WebhookEvent.deleteOne({ eventId }).catch(() => { });
                }
            }
            throw processErr;
        }
        await Promise.all([invalidateAnalyticsCache(), invalidateDppPyqCache()]);
        res.status(200).json({ success: true, received: true });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Get all verified orders for Admin Dashboard & Purchases Table
 */
export const getOrdersList = async (req, res) => {
    try {
        const { status, courseId, limit = 50, page = 1 } = req.query;
        const filter = {};
        if (typeof status === 'string' && status && status !== 'ALL') {
            filter.status = status;
        }
        if (typeof courseId === 'string' && courseId && courseId !== 'ALL') {
            filter.courseId = courseId;
        }
        const { page: safePage, limit: safeLimit, skip } = getPagination(page, limit, 50, 100);
        const orders = await Order.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(safeLimit);
        const total = await Order.countDocuments(filter);
        // Calculate aggregated metrics
        const [stats] = await Order.aggregate([
            {
                $group: {
                    _id: null,
                    totalGrossRevenue: {
                        $sum: {
                            $cond: [{ $eq: ['$status', 'SUCCESS'] }, '$amount', 0]
                        }
                    },
                    totalRefunds: {
                        $sum: '$refundAmount'
                    },
                    successfulCount: {
                        $sum: {
                            $cond: [{ $eq: ['$status', 'SUCCESS'] }, 1, 0]
                        }
                    }
                }
            }
        ]);
        res.status(200).json({
            success: true,
            data: orders,
            pagination: {
                total,
                page: safePage,
                pages: Math.ceil(total / safeLimit)
            },
            summary: {
                totalGrossRevenue: stats?.totalGrossRevenue || 0,
                totalRefunds: stats?.totalRefunds || 0,
                netRevenue: (stats?.totalGrossRevenue || 0) - (stats?.totalRefunds || 0),
                successfulCount: stats?.successfulCount || 0
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Get authentic student enrolled orders and receipts
 */
export const getMyOrders = async (req, res) => {
    try {
        const userId = req.user?._id;
        const email = req.user?.email;
        const query = {};
        if (userId && email) {
            query.$or = [{ userId }, { studentEmail: email }];
        }
        else if (userId) {
            query.userId = userId;
        }
        else if (email) {
            query.studentEmail = email;
        }
        const orders = await Order.find(query).sort({ createdAt: -1 });
        res.status(200).json({
            success: true,
            data: orders
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
const __invoiceDirname = path.dirname(fileURLToPath(import.meta.url));
/**
 * Render an authoritative, EJS-templated GST Tax Invoice HTML for PDF download.
 * Enforces object-level ownership on req.user's Orders or enrolledCourses.
 */
export const renderOrderInvoiceHtml = async (req, res) => {
    try {
        if (!req.user) {
            res.status(401).json({ success: false, message: 'Authentication required' });
            return;
        }
        const reqOrderId = String(req.body?.orderId || '').trim();
        const reqCourseId = String(req.body?.courseId || '').trim();
        const reqCourseTitle = String(req.body?.courseTitle || '').trim();
        if (!reqOrderId && !reqCourseId) {
            res.status(400).json({ success: false, message: 'orderId or courseId is required' });
            return;
        }
        const userId = req.user._id;
        const email = req.user.email;
        const ownerOr = [];
        if (userId)
            ownerOr.push({ userId });
        if (email)
            ownerOr.push({ studentEmail: email });
        let matchedOrder = null;
        if (reqOrderId && !reqOrderId.startsWith('ENR-') && ownerOr.length > 0) {
            matchedOrder = await Order.findOne({
                $and: [
                    { $or: ownerOr },
                    { $or: [{ orderId: reqOrderId }, { paymentId: reqOrderId }] },
                    { status: 'SUCCESS' }
                ]
            }).lean();
        }
        let isAuthorized = Boolean(matchedOrder);
        let resolvedCourseTitle = matchedOrder?.courseTitle || reqCourseTitle || 'DK Sir JEE Mathematics Batch';
        let resolvedCourseId = String(matchedOrder?.courseId || reqCourseId || 'jee-course');
        if (!isAuthorized) {
            const enrolled = Array.isArray(req.user.enrolledCourses)
                ? req.user.enrolledCourses
                : [];
            const enrolledSet = new Set(enrolled
                .map((c) => (typeof c === 'string' ? c : c?.courseId || c?.id || c?._id || String(c)))
                .filter(Boolean)
                .map((s) => s.toLowerCase()));
            let courseDoc = null;
            if (reqCourseId) {
                const isObjId = mongoose.Types.ObjectId.isValid(reqCourseId);
                courseDoc = await Course.findOne(isObjId
                    ? { $or: [{ id: reqCourseId }, { slug: reqCourseId }, { _id: reqCourseId }] }
                    : { $or: [{ id: reqCourseId }, { slug: reqCourseId }] })
                    .select('_id id slug title isFree price')
                    .lean()
                    .catch(() => null);
            }
            if (enrolledSet.has(reqCourseId.toLowerCase()) ||
                (courseDoc &&
                    (enrolledSet.has(String(courseDoc.id || '').toLowerCase()) ||
                        enrolledSet.has(String(courseDoc.slug || '').toLowerCase()) ||
                        enrolledSet.has(String(courseDoc._id || '').toLowerCase()))) ||
                enrolledSet.has('all-access')) {
                isAuthorized = true;
                if (courseDoc?.title)
                    resolvedCourseTitle = courseDoc.title;
                if (courseDoc?.slug || courseDoc?.id)
                    resolvedCourseId = String(courseDoc.slug || courseDoc.id);
            }
        }
        if (!isAuthorized) {
            res.status(403).json({ success: false, message: 'Forbidden: Invoice does not belong to this account' });
            return;
        }
        const gross = matchedOrder ? Number(matchedOrder.amount || 0) : 0;
        const base = Math.round(gross / 1.18);
        const gst = gross - base;
        const isFree = gross === 0;
        const dateObj = new Date(matchedOrder?.createdAt || Date.now());
        const formattedDate = dateObj.toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric'
        });
        const invoiceData = {
            orderId: matchedOrder?.orderId || matchedOrder?.paymentId || reqOrderId || `ENR-${resolvedCourseId.slice(0, 10).toUpperCase()}`,
            orderDate: formattedDate,
            paymentGateway: matchedOrder?.paymentGateway
                ? `${matchedOrder.paymentGateway} · Online`
                : isFree
                    ? 'Direct Enrollment · Free'
                    : 'Razorpay · UPI / NetBanking',
            studentName: req.user.name || 'DK Academy Student',
            studentId: req.user.studentId || String(req.user._id || ''),
            studentPhone: req.user.phone || 'Not provided',
            studentEmail: req.user.email || 'student@dkacademyjee.com',
            targetExam: req.user.targetExam || 'JEE Main & Advanced',
            enrollmentStatus: 'Admission Confirmed',
            campusTag: 'Digital LMS & Classroom',
            validityTag: isFree ? 'Active access' : '2-year validity',
            courseTitle: resolvedCourseTitle,
            price: isFree ? '₹0.00' : `₹${gross.toLocaleString('en-IN')}`,
            baseTuition: `₹${base.toLocaleString('en-IN')}`,
            gstAmount: `₹${gst.toLocaleString('en-IN')}`,
            totalAmount: isFree ? '₹0.00 (Scholarship)' : `₹${gross.toLocaleString('en-IN')}`,
            isFree,
            gstin: '07AABCU9603R1ZM',
            sac: '999293'
        };
        const candidateTemplatePaths = [
            path.join(__invoiceDirname, '../templates/invoice.ejs'),
            path.join(process.cwd(), 'backend', 'src', 'templates', 'invoice.ejs'),
            path.join(process.cwd(), 'src', 'templates', 'invoice.ejs')
        ];
        const templatePath = candidateTemplatePaths.find((p) => fs.existsSync(p));
        if (!templatePath) {
            res.status(500).json({ success: false, message: 'Invoice template unavailable' });
            return;
        }
        const html = await ejs.renderFile(templatePath, invoiceData);
        res.status(200).json({
            success: true,
            data: {
                orderId: invoiceData.orderId,
                html
            }
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message || 'Failed to render invoice' });
    }
};
/**
 * Create a manual offline fee slip / invoice directly in MongoDB Order model
 */
export const createAdminInvoice = async (req, res) => {
    try {
        const { studentName, studentEmail, studentPhone, rollNo, courseTitle, courseId, amount, centerType, paymentChannel, paymentRef, paymentStatus, installmentNote } = req.body;
        if (!studentName || !String(studentName).trim() || !amount) {
            res.status(400).json({ success: false, message: 'Student name and gross amount are required' });
            return;
        }
        const numericAmount = Number(amount);
        if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
            res.status(400).json({ success: false, message: 'Gross amount must be a positive number' });
            return;
        }
        const orderCount = await Order.countDocuments();
        const invoiceNo = `INV-2026-${String(843 + orderCount).padStart(4, '0')}`;
        const orderId = `ord_manual_${Date.now()}`;
        const paymentId = paymentRef || `pay_cash_${Date.now()}`;
        const newOrder = await Order.create({
            orderId,
            paymentId,
            studentName: String(studentName).trim(),
            studentEmail: studentEmail || `student.${String(rollNo || Date.now()).replace(/[^0-9]/g, '')}@dkacademy.com`,
            studentPhone: studentPhone ? String(studentPhone).trim() : '',
            courseId: courseId || 'general',
            courseTitle: courseTitle || 'JEE Ultimate Classroom',
            amount: numericAmount,
            currency: 'INR',
            status: paymentStatus === 'PARTIAL' ? 'PENDING' : 'SUCCESS',
            paymentGateway: paymentChannel === 'Cash Desk' ? 'Direct' : paymentChannel || 'Manual',
            notes: {
                invoiceNo,
                rollNo,
                centerType: centerType || 'Dwarka Center',
                paymentChannel: paymentChannel || 'Cash Desk',
                installmentNote
            }
        });
        const payload = {
            orderId: newOrder.orderId,
            paymentId: newOrder.paymentId,
            studentName: newOrder.studentName,
            studentEmail: newOrder.studentEmail,
            courseTitle: newOrder.courseTitle,
            amount: newOrder.amount,
            status: newOrder.status,
            paymentGateway: newOrder.paymentGateway,
            createdAt: newOrder.createdAt,
            notes: newOrder.notes
        };
        await invalidateAnalyticsCache();
        broadcastPaymentSuccess(payload);
        res.status(201).json({
            success: true,
            message: `Invoice ${invoiceNo} issued and saved to database successfully`,
            data: newOrder
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Update Order/Invoice status
 */
export const updateOrderStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status, refundAmount } = req.body;
        const existingOrder = await Order.findById(id);
        if (!existingOrder) {
            res.status(404).json({ success: false, message: 'Order not found' });
            return;
        }
        const updateData = {};
        if (status) {
            const normalizedStatus = String(status).toUpperCase();
            if (!['PENDING', 'SUCCESS', 'FAILED', 'REFUNDED'].includes(normalizedStatus)) {
                res.status(400).json({
                    success: false,
                    message: `Invalid status "${status}". Must be one of PENDING, SUCCESS, FAILED, REFUNDED.`
                });
                return;
            }
            updateData.status = normalizedStatus;
        }
        if (refundAmount !== undefined) {
            const parsedRefund = Number(refundAmount);
            if (!Number.isFinite(parsedRefund) || parsedRefund < 0) {
                res.status(400).json({ success: false, message: 'Refund amount must be a valid non-negative number.' });
                return;
            }
            if (parsedRefund > 0 && !['SUCCESS', 'REFUNDED'].includes(existingOrder.status)) {
                res.status(400).json({
                    success: false,
                    message: `Cannot issue a refund for an order in "${existingOrder.status}" status.`
                });
                return;
            }
            if (parsedRefund > Number(existingOrder.amount || 0)) {
                res.status(400).json({
                    success: false,
                    message: `Refund amount (₹${parsedRefund}) cannot exceed original order amount (₹${existingOrder.amount}).`
                });
                return;
            }
            updateData.refundAmount = Math.round(parsedRefund * 100) / 100;
        }
        if (status === 'REFUNDED') {
            if (!['SUCCESS', 'REFUNDED'].includes(existingOrder.status)) {
                res.status(400).json({
                    success: false,
                    message: `Cannot mark a "${existingOrder.status}" order as REFUNDED.`
                });
                return;
            }
            if (updateData.refundAmount === undefined) {
                updateData.refundAmount = existingOrder.refundAmount && existingOrder.refundAmount > 0
                    ? existingOrder.refundAmount
                    : existingOrder.amount;
            }
        }
        const order = await Order.findByIdAndUpdate(id, updateData, { new: true, runValidators: true });
        if (!order) {
            res.status(404).json({ success: false, message: 'Order not found' });
            return;
        }
        await invalidateAnalyticsCache();
        broadcastPaymentSuccess({
            orderId: order.orderId,
            paymentId: order.paymentId,
            studentName: order.studentName,
            amount: order.amount,
            status: order.status,
            courseTitle: order.courseTitle,
            timestamp: Date.now()
        });
        res.status(200).json({ success: true, data: order });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Delete / Void Order
 */
export const deleteOrder = async (req, res) => {
    try {
        const { id } = req.params;
        const idStr = String(id).trim();
        const escapedId = idStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const isObjectId = mongoose.Types.ObjectId.isValid(idStr) && idStr.length === 24;
        const matchConditions = [
            ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(idStr) }] : []),
            { orderId: idStr },
            { paymentId: idStr },
            { 'notes.invoiceNo': idStr },
            { 'notes.invoiceNo': new RegExp(`^${escapedId}$`, 'i') },
            { orderId: new RegExp(`${escapedId}$`, 'i') }
        ];
        const order = await Order.findOneAndDelete({ $or: matchConditions });
        await invalidateAnalyticsCache();
        broadcastCMSUpdated('orders', String(id));
        res.status(200).json({
            success: true,
            message: order ? 'Order deleted successfully' : 'Order record cleared'
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
/**
 * Purge all demo/mock/seed payments from database
 */
export const purgeDemoOrders = async (_req, res) => {
    try {
        const result = await Order.deleteMany({
            $or: [
                { orderId: { $in: ['order_rzp_101', 'order_rzp_102', 'order_desk_103', 'order_rzp_104', 'order_rzp_105', 'order_desk_106'] } },
                { 'notes.invoiceNo': { $in: ['INV-2026-0842', 'INV-2026-0841', 'INV-2026-0840', 'INV-2026-0839', 'INV-2026-0838', 'INV-2026-0837'] } },
                { studentEmail: { $regex: /@jee2026\.in$/i } }
            ]
        });
        await invalidateAnalyticsCache();
        broadcastCMSUpdated('orders', 'all_purged');
        res.status(200).json({
            success: true,
            message: `Purged ${result.deletedCount} demo orders from database successfully.`
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
