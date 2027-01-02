import { Router } from 'express';
import { z } from 'zod';
import {
  createOrder,
  verifyPayment,
  freeEnroll,
  getOrdersList,
  getMyOrders,
  renderOrderInvoiceHtml,
  createAdminInvoice,
  updateOrderStatus,
  deleteOrder,
  purgeDemoOrders
} from '../controllers/paymentController.js';
import { protect, directoryProtect, optionalProtect, authorize } from '../middlewares/authMiddleware.js';
import { validate, idOrSlugParamSchema } from '../middlewares/validateMiddleware.js';
import { paymentActionLimiter } from '../middlewares/securityMiddleware.js';
import { idempotencyMiddleware } from '../middlewares/idempotencyMiddleware.js';

const router = Router();

const createOrderSchema = z
  .object({
    amount: z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/)]).transform((v) => Number(v)).optional(),
    quantity: z.number().int('Quantity must be a positive integer').min(1, 'Quantity must be at least 1').max(1, 'Only 1 enrollment quantity is permitted per checkout').optional(),
    courseId: z.string().trim().min(1, 'Valid courseId is required'),
    courseTitle: z.string().trim().optional(),
    couponCode: z.string().trim().optional(),
    studentName: z.string().trim().optional(),
    studentEmail: z.union([z.string().trim().email(), z.literal('')]).optional(),
    studentPhone: z.string().trim().optional(),
    parentDetails: z.record(z.string(), z.unknown()).optional(),
    studentMeta: z.record(z.string(), z.unknown()).optional()
  })
  .strict();

const verifyPaymentSchema = z
  .object({
    razorpay_order_id: z.string().trim().min(1, 'Order ID is required'),
    razorpay_payment_id: z.string().trim().min(1, 'Payment ID is required'),
    razorpay_signature: z.string().trim().min(1, 'Signature is required'),
    courseId: z.string().trim().optional()
  })
  .strict();

const freeEnrollSchema = z
  .object({
    courseId: z.string().trim().min(1, 'Valid courseId is required'),
    couponCode: z.string().trim().optional(),
    studentName: z.string().trim().optional(),
    studentEmail: z.union([z.string().trim().email(), z.literal('')]).optional(),
    studentPhone: z.string().trim().optional()
  })
  .strict();

const updateOrderStatusSchema = z
  .object({
    status: z.enum(['SUCCESS', 'PENDING', 'FAILED', 'REFUNDED']).optional(),
    refundAmount: z.number().min(0).optional()
  })
  .strict();

const adminInvoiceSchema = z
  .object({
    studentName: z.string().trim().min(1, 'Student name is required'),
    studentEmail: z.string().trim().email().optional(),
    studentPhone: z.string().trim().optional(),
    rollNo: z.string().trim().optional(),
    courseTitle: z.string().trim().optional(),
    courseId: z.string().trim().optional(),
    amount: z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/)]).transform((v) => Number(v)),
    centerType: z.string().trim().optional(),
    paymentChannel: z.string().trim().optional(),
    paymentRef: z.string().trim().optional(),
    paymentStatus: z.string().trim().optional(),
    installmentNote: z.string().trim().optional()
  })
  .strict();

// Order creation and payment verification (protected with Redis-backed Idempotency-Key middleware)
router.post(
  '/create-order',
  paymentActionLimiter,
  optionalProtect,
  idempotencyMiddleware({ namespace: 'payment-create-order', ttlSeconds: 86400 }),
  validate({ body: createOrderSchema }),
  createOrder
);
router.post(
  '/verify',
  paymentActionLimiter,
  optionalProtect,
  idempotencyMiddleware({ namespace: 'payment-verify', ttlSeconds: 86400 }),
  validate({ body: verifyPaymentSchema }),
  verifyPayment
);
router.post(
  '/free-enroll',
  paymentActionLimiter,
  protect,
  idempotencyMiddleware({ namespace: 'payment-free-enroll', ttlSeconds: 86400 }),
  validate({ body: freeEnrollSchema }),
  freeEnroll
);

const invoiceRenderSchema = z
  .object({
    orderId: z.string().trim().optional(),
    courseId: z.string().trim().optional(),
    courseTitle: z.string().trim().optional()
  })
  .strict();

// Student personal orders and fee receipts
router.get('/my-orders', protect, getMyOrders);
router.post('/invoice-render', protect, validate({ body: invoiceRenderSchema }), renderOrderInvoiceHtml);

// Admin orders list, manual invoice creation, and management (strictly RBAC protected)
router.get('/orders', protect, authorize('SUPER_ADMIN', 'ADMIN', 'COUNSELOR'), getOrdersList);
router.post(
  '/admin-invoice',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN'),
  idempotencyMiddleware({ namespace: 'payment-admin-invoice', ttlSeconds: 86400 }),
  validate({ body: adminInvoiceSchema }),
  createAdminInvoice
);
router.patch(
  '/orders/:id/status',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN'),
  validate({ params: idOrSlugParamSchema, body: updateOrderStatusSchema }),
  updateOrderStatus
);
router.delete(
  '/orders/:id',
  protect,
  authorize('SUPER_ADMIN'),
  validate({ params: idOrSlugParamSchema }),
  deleteOrder
);
router.post('/orders-purge-demo', protect, authorize('SUPER_ADMIN'), purgeDemoOrders);

export default router;
