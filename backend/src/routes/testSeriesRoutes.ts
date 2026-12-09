import { Router } from 'express';
import { z } from 'zod';
import {
  getAllTestSeries,
  getMyTestSubmissions,
  getTestSeriesByIdOrSlug,
  createTestSeries,
  updateTestSeries,
  deleteTestSeries,
  submitTestSeries,
  autosaveTestProgress,
  getTestProgress,
  getTestSeriesSubmissionSolution,
  getTestSeriesSubmissionStatus,
  getTestSeriesSolutionAdminOverview,
  updateTestSeriesSolutionConfig,
  unlockTestSeries
} from '../controllers/testSeriesController.js';
import { formatMathWithAi } from '../controllers/aiFormatController.js';
import { protect, authorize, optionalProtect } from '../middlewares/authMiddleware.js';
import { validate, idOrSlugParamSchema } from '../middlewares/validateMiddleware.js';
import { aiActionLimiter } from '../middlewares/securityMiddleware.js';

const router = Router();

const createTestSeriesSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().trim().min(1, 'Title is required'),
    subtitle: z.string().optional(),
    slug: z.string().trim().optional(),
    description: z.string().optional(),
    badgeCode: z.string().optional(),
    examType: z.string().optional(),
    targetClass: z.string().optional(),
    targetCohort: z.string().optional(),
    format: z.string().optional(),
    difficulty: z.string().optional(),
    targetExam: z.string().optional(),
    mode: z.string().optional(),
    courseName: z.string().optional(),
    pattern: z.string().optional(),
    syllabusPdfUrl: z.string().optional(),
    durationMinutes: z.any().optional(),
    totalQuestions: z.any().optional(),
    totalMarks: z.any().optional(),
    subjects: z.array(z.string()).optional(),
    markingScheme: z.any().optional(),
    instructions: z.array(z.string()).optional(),
    questions: z.array(z.any()).optional(),
    batch: z.string().optional(),
    targetBatches: z.array(z.string()).optional(),
    totalTests: z.any().optional(),
    price: z.any().optional(),
    originalPrice: z.any().optional(),
    isFree: z.boolean().optional(),
    isPublished: z.boolean().optional(),
    status: z.string().optional(),
    schedule: z.any().optional(),
    attemptsCount: z.number().optional(),
    syllabus: z.any().optional(),
    syllabusText: z.string().optional(),
    tests: z.array(z.any()).optional()
  })
  .passthrough();

// Student attended test series (real DB submissions joined with live non-deleted tests)
router.get('/my-submissions', protect, getMyTestSubmissions);

// Public routes for catalog & CBT simulator
router.get('/', optionalProtect, getAllTestSeries);
router.get('/:id', optionalProtect, getTestSeriesByIdOrSlug);

// Submission, Autosave & Student-Specific Solution Scheduling
router.post('/:id/submit', optionalProtect, submitTestSeries);
router.post('/:id/autosave', optionalProtect, autosaveTestProgress);
router.get('/:id/progress', optionalProtect, getTestProgress);
router.get('/submissions/:submissionId/status', optionalProtect, getTestSeriesSubmissionStatus);
router.get('/submissions/:submissionId/solution', optionalProtect, getTestSeriesSubmissionSolution);

// Admin Solution Management & Overview
router.get(
  '/:id/solution-admin-overview',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'),
  getTestSeriesSolutionAdminOverview
);
router.patch(
  '/:id/solution-config',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'),
  updateTestSeriesSolutionConfig
);

// Post-payment test unlock (Strictly protected)
router.post(
  '/:id/unlock',
  protect,
  unlockTestSeries
);

// Mathematical KaTeX formatting utility (Staff/Admin protected to protect Gemini API quota)
router.post(
  '/ai-format-math',
  aiActionLimiter,
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'),
  formatMathWithAi
);

router.post(
  '/',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'),
  validate({ body: createTestSeriesSchema }),
  createTestSeries
);
router.put(
  '/:id',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'),
  validate({ params: idOrSlugParamSchema }),
  updateTestSeries
);
router.delete(
  '/:id',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'),
  validate({ params: idOrSlugParamSchema }),
  deleteTestSeries
);

export default router;
