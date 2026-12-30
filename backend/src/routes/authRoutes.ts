import { Router } from 'express';
import { z } from 'zod';
import {
  register,
  login,
  googleAuth,
  adminLogin,
  logout,
  refreshSession,
  getMe,
  updateProfile,
  enrollCourse,
  getStudentsList,
  getStaffList,
  createStudentByAdmin,
  updateStudentByAdmin,
  createStaffByAdmin,
  updateStaffByAdmin,
  updateStaffPasswordByAdmin,
  unlockStaffByAdmin,
  deleteUserByAdmin,
  forgotPassword,
  verifyResetOtp,
  resetPassword,
  checkRecoveryPhone,
  resetPasswordWithFirebase,
  sendSignupOtp,
  verifySignupOtp
} from '../controllers/authController.js';
import { protect, optionalProtect, authorize, directoryProtect } from '../middlewares/authMiddleware.js';
import { validate, idOrSlugParamSchema } from '../middlewares/validateMiddleware.js';
import { ipKeyGenerator } from 'express-rate-limit';
import { createDistributedRateLimiter } from '../middlewares/securityMiddleware.js';

const router = Router();

// Distributed Redis rate limiter for authentication endpoints (fail-closed)
const authLimiter = createDistributedRateLimiter({
  prefix: 'rl:auth:',
  windowMs: 60 * 1000, // 1 minute
  max: 20, // max 20 attempts per minute per IP
  failurePolicy: 'fail-closed',
  message: { success: false, message: 'Too many login attempts from this network. Please wait 1 minute before trying again.' }
});

// Dedicated distributed IP-based OTP limiter (fail-closed)
const otpLimiter = createDistributedRateLimiter({
  prefix: 'rl:otp:',
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  failurePolicy: 'fail-closed',
  message: { success: false, message: 'Too many recovery requests from this IP. Please wait 15 minutes before requesting again.' }
});

// Distributed per-phone / per-email OTP limiter (fail-closed)
const otpIdentifierLimiter = createDistributedRateLimiter({
  prefix: 'rl:otp_id:',
  windowMs: 15 * 60 * 1000,
  max: 5,
  failurePolicy: 'fail-closed',
  keyGenerator: (req) => {
    const raw = String(req.body?.phone || req.body?.email || req.body?.identifier || '')
      .trim()
      .toLowerCase();
    const digits = raw.replace(/\D/g, '').slice(-10);
    if (!raw.includes('@') && digits.length === 10) return `otp_phone:${digits}`;
    if (raw) return `otp_id:${raw}`;
    return `otp_ip:${ipKeyGenerator(req.ip || '0.0.0.0')}`;
  },
  message: {
    success: false,
    message: 'Too many recovery attempts for this account. Please wait 15 minutes before trying again.'
  }
});

// Zod Validation Schemas
const forgotPasswordSchema = z
  .object({
    email: z.string().trim().optional(),
    phone: z.string().trim().optional(),
    identifier: z.string().trim().optional()
  })
  .strict()
  .refine((data) => data.email || data.phone || data.identifier, {
    message: 'Please provide either registered email address or mobile number'
  });

const verifyOtpSchema = z
  .object({
    email: z.string().trim().optional(),
    phone: z.string().trim().optional(),
    identifier: z.string().trim().optional(),
    otp: z.string().trim().length(6, 'Recovery code must be exactly 6 digits')
  })
  .strict();

const resetPasswordSchema = z
  .object({
    email: z.string().trim().optional(),
    phone: z.string().trim().optional(),
    identifier: z.string().trim().optional(),
    otp: z.string().trim().length(6, 'Recovery code must be exactly 6 digits'),
    password: z.string().min(6, 'New password must be at least 6 characters').optional(),
    newPassword: z.string().min(6, 'New password must be at least 6 characters').optional()
  })
  .strict()
  .refine((data) => data.password || data.newPassword, {
    message: 'New password is required'
  });

const checkRecoveryPhoneSchema = z
  .object({
    phone: z.string().trim().optional(),
    identifier: z.string().trim().optional()
  })
  .strict()
  .refine((data) => data.phone || data.identifier, {
    message: 'Mobile number is required'
  });

const resetPasswordFirebaseSchema = z
  .object({
    phone: z.string().trim().optional(),
    identifier: z.string().trim().optional(),
    firebaseToken: z.string().trim().min(10, 'Firebase verification token is required'),
    password: z.string().min(6, 'New password must be at least 6 characters').optional(),
    newPassword: z.string().min(6, 'New password must be at least 6 characters').optional()
  })
  .strict()
  .refine((data) => (data.phone || data.identifier) && (data.password || data.newPassword), {
    message: 'Mobile number and new password are required'
  });

// Zod Validation Schemas
const registerSchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
    email: z.string().trim().email('Valid email address required').optional().or(z.literal('')),
    password: z.string().min(6, 'Password must be at least 6 characters'),
    phone: z.string().trim().optional().or(z.literal('')),
    targetExam: z.string().trim().optional(),
    targetClass: z.string().trim().optional(),
    targetYear: z.string().trim().optional()
  })
  .strict()
  .refine((data) => (data.phone && data.phone.trim().length >= 10) || (data.email && data.email.trim().length > 0), {
    message: 'Please provide either a valid 10-digit mobile number or email address'
  });

const loginSchema = z
  .object({
    email: z.string().trim().optional().or(z.literal('')),
    phone: z.string().trim().optional().or(z.literal('')),
    identifier: z.string().trim().optional().or(z.literal('')),
    password: z.string().min(1, 'Password is required')
  })
  .strict()
  .refine((data) => (data.identifier && data.identifier.trim().length > 0) || (data.phone && data.phone.trim().length > 0) || (data.email && data.email.trim().length > 0), {
    message: 'Please provide phone number or email address'
  });

const googleAuthSchema = z
  .object({
    token: z.string().optional(),
    credential: z.string().optional(),
    idToken: z.string().optional(),
    accessToken: z.string().optional(),
    email: z.string().email().optional(),
    name: z.string().optional(),
    googleId: z.string().optional()
  })
  .strict();

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    email: z.string().trim().email('Invalid email address').optional().or(z.literal('')),
    phone: z.string().trim().optional(),
    avatarUrl: z.string().trim().optional(),
    targetExam: z.string().trim().optional(),
    targetClass: z.string().trim().optional(),
    targetYear: z.string().trim().optional(),
    preferredLanguage: z.string().trim().optional(),
    city: z.string().trim().optional(),
    state: z.string().trim().optional(),
    parentName: z.string().trim().optional(),
    parentPhone: z.string().trim().optional(),
    schoolName: z.string().trim().optional(),
    board: z.string().trim().optional(),
    dob: z.string().trim().optional(),
    bio: z.string().trim().optional(),
    designation: z.string().trim().optional(),
    department: z.string().trim().optional(),
    currentPassword: z.string().min(1).optional(),
    password: z.string().min(6).optional()
  })
  .strict();

const enrollCourseSchema = z
  .object({
    courseId: z.string().trim().min(1, 'courseId is required')
  })
  .strict();

const updatePasswordSchema = z
  .object({
    password: z.string().min(6, 'New password must be at least 6 characters')
  })
  .strict();

const createStudentSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(100),
    email: z.string().trim().email('Valid email address is required'),
    phone: z.string().trim().optional(),
    targetClass: z.string().trim().optional(),
    targetYear: z.string().trim().optional(),
    targetExam: z.string().trim().optional()
  })
  .strict();

const updateStudentSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    email: z.string().trim().email().optional().or(z.literal('')),
    phone: z.string().trim().optional(),
    targetGrade: z.string().trim().optional(),
    targetClass: z.string().trim().optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
    targetExam: z.string().trim().optional(),
    targetYear: z.string().trim().optional(),
    parentRelation: z.string().trim().optional(),
    parentName: z.string().trim().optional(),
    parentPhone: z.string().trim().optional(),
    parentAltPhone: z.string().trim().optional(),
    parentEmail: z.string().trim().email().optional().or(z.literal('')),
    city: z.string().trim().optional(),
    state: z.string().trim().optional(),
    address: z.record(z.string(), z.unknown()).optional()
  })
  .strict();

const STAFF_ROLE_VALUES = ['TEACHER', 'COUNSELOR', 'LEAD_MANAGER', 'CMS_MANAGER', 'ADMIN', 'SUPER_ADMIN'] as const;

const createStaffSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(100),
    email: z.string().trim().email('Valid email address is required'),
    phone: z.string().trim().optional(),
    role: z.string().trim().optional(),
    department: z.string().trim().optional(),
    designation: z.string().trim().optional(),
    specialization: z.string().trim().optional(),
    password: z.string().min(6).optional()
  })
  .strict();

const updateStaffSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    email: z.string().trim().email('Valid email address is required').optional(),
    phone: z.string().trim().optional(),
    department: z.string().trim().max(100).optional(),
    designation: z.string().trim().max(120).optional(),
    specialization: z.string().trim().max(120).optional(),
    role: z.string().trim().optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
    isSuspended: z.boolean().optional(),
    password: z.string().min(6, 'Password must be at least 6 characters').optional()
  })
  .strict();
void STAFF_ROLE_VALUES;

const sendSignupOtpSchema = z
  .object({
    name: z.string().trim().optional(),
    email: z.string().trim().email('Valid email address is required'),
    phone: z.string().trim().optional()
  })
  .strict();

const verifySignupOtpSchema = z
  .object({
    email: z.string().trim().email('Valid email address is required'),
    otp: z.string().trim().regex(/^\d{6}$/, 'OTP must be a 6-digit code')
  })
  .strict();

// Public Auth Endpoints
router.post('/register', authLimiter, validate({ body: registerSchema }), register);
router.post('/send-signup-otp', otpLimiter, otpIdentifierLimiter, validate({ body: sendSignupOtpSchema }), sendSignupOtp);
router.post('/verify-signup-otp', authLimiter, otpIdentifierLimiter, validate({ body: verifySignupOtpSchema }), verifySignupOtp);
router.post('/login', authLimiter, validate({ body: loginSchema }), login);
router.post('/google', authLimiter, validate({ body: googleAuthSchema }), googleAuth);
router.post('/admin-login', authLimiter, validate({ body: loginSchema }), adminLogin);
router.post('/logout', optionalProtect, logout);

// Password Recovery & OTP Endpoints
router.post('/forgot-password', otpLimiter, otpIdentifierLimiter, validate({ body: forgotPasswordSchema }), forgotPassword);
router.post('/verify-reset-otp', otpLimiter, otpIdentifierLimiter, validate({ body: verifyOtpSchema }), verifyResetOtp);
router.post('/reset-password', authLimiter, otpIdentifierLimiter, validate({ body: resetPasswordSchema }), resetPassword);
router.post('/check-recovery-phone', otpLimiter, otpIdentifierLimiter, validate({ body: checkRecoveryPhoneSchema }), checkRecoveryPhone);
router.post('/reset-password-firebase', authLimiter, otpIdentifierLimiter, validate({ body: resetPasswordFirebaseSchema }), resetPasswordWithFirebase);

// Protected Student / User Endpoints
router.get('/me', protect, getMe);
router.post('/refresh', optionalProtect, refreshSession);
router.put('/profile', protect, validate({ body: updateProfileSchema }), updateProfile);
router.post('/enroll-course', protect, validate({ body: enrollCourseSchema }), enrollCourse);
router.post('/enroll', protect, validate({ body: enrollCourseSchema }), enrollCourse);

// Admin User Lists & Directory Management (supports valid JWT and admin session)
router.get('/students', directoryProtect, getStudentsList);
router.post('/students', protect, authorize('SUPER_ADMIN', 'ADMIN', 'COUNSELOR'), validate({ body: createStudentSchema }), createStudentByAdmin);
router.put('/students/:id', protect, authorize('SUPER_ADMIN', 'ADMIN', 'COUNSELOR'), validate({ params: idOrSlugParamSchema, body: updateStudentSchema }), updateStudentByAdmin);
router.patch('/students/:id', protect, authorize('SUPER_ADMIN', 'ADMIN', 'COUNSELOR'), validate({ params: idOrSlugParamSchema, body: updateStudentSchema }), updateStudentByAdmin);
router.delete('/students/:id', protect, authorize('SUPER_ADMIN', 'ADMIN'), deleteUserByAdmin);
router.get('/staff', directoryProtect, getStaffList);
router.post('/staff', protect, authorize('SUPER_ADMIN', 'ADMIN'), validate({ body: createStaffSchema }), createStaffByAdmin);
router.put(
  '/staff/:id',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN'),
  validate({ params: idOrSlugParamSchema, body: updateStaffSchema }),
  updateStaffByAdmin
);
router.put(
  '/staff/:id/password',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN'),
  validate({ params: idOrSlugParamSchema, body: updatePasswordSchema }),
  updateStaffPasswordByAdmin
);
router.put(
  '/staff/:id/unlock',
  protect,
  authorize('SUPER_ADMIN'),
  validate({ params: idOrSlugParamSchema }),
  unlockStaffByAdmin
);
router.post(
  '/staff/:id/unlock',
  protect,
  authorize('SUPER_ADMIN'),
  validate({ params: idOrSlugParamSchema }),
  unlockStaffByAdmin
);
router.delete(
  '/staff/:id',
  protect,
  authorize('SUPER_ADMIN'),
  validate({ params: idOrSlugParamSchema }),
  deleteUserByAdmin
);
router.delete(
  '/users/:id',
  protect,
  authorize('SUPER_ADMIN'),
  validate({ params: idOrSlugParamSchema }),
  deleteUserByAdmin
);

export default router;
