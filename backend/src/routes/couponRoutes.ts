import { Router } from 'express';
import { z } from 'zod';
import {
  getAllCoupons,
  getActiveCoupons,
  createCoupon,
  updateCoupon,
  deleteCoupon,
  validateAndApplyCoupon
} from '../controllers/couponController.js';
import { protect, authorize, optionalProtect } from '../middlewares/authMiddleware.js';
import { validate } from '../middlewares/validateMiddleware.js';

const router = Router();

const createCouponSchema = z
  .object({
    code: z.string().trim().min(2).max(30),
    discountType: z.enum(['percent', 'flat']).optional(),
    discountValue: z.number().positive(),
    label: z.string().trim().optional(),
    description: z.string().trim().optional(),
    usageLimit: z.number().int().min(1).optional(),
    minCoursePrice: z.number().min(0).optional(),
    maxDiscountAmount: z.number().min(0).optional(),
    applicableCourses: z.array(z.string()).optional(),
    expiryDate: z.string().optional(),
    isActive: z.boolean().optional()
  })
  .strict();

const validateCouponSchema = z
  .object({
    code: z.string().trim().min(1),
    coursePrice: z.number().min(0).optional(),
    courseId: z.string().trim().optional(),
    apply: z.boolean().optional()
  })
  .strict();

router.get('/active', optionalProtect, getActiveCoupons);
router.get('/', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER'), getAllCoupons);
router.post('/', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER'), validate({ body: createCouponSchema }), createCoupon);
router.post('/validate', optionalProtect, validate({ body: validateCouponSchema }), validateAndApplyCoupon);
router.put('/:id', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER'), updateCoupon);
router.delete('/:id', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER'), deleteCoupon);

export default router;

