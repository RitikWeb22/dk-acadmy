import { Router } from 'express';
import { z } from 'zod';
import {
  getFreeLectures,
  getFreeLectureById,
  createFreeLecture,
  updateFreeLecture,
  updateCourseTrack,
  deleteFreeLecture,
  deleteCourseTrack,
  enforce5FreeRule,
  reorderFreeLectureTracks
} from '../controllers/freeLectureController.js';
import { protect, optionalProtect, authorize } from '../middlewares/authMiddleware.js';
import { validate } from '../middlewares/validateMiddleware.js';

const router = Router();

const createFreeLectureSchema = z
  .object({
    title: z.string().trim().min(2, 'Title is required'),
    subject: z.string().trim().optional(),
    trackId: z.string().trim().optional(),
    trackTitle: z.string().trim().optional(),
    trackOrder: z.coerce.number().int().min(0).optional(),
    order: z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number).optional(),
    duration: z.string().optional(),
    isFree: z.boolean().optional(),
    price: z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/)]).transform(Number).optional(),
    discountPrice: z.union([z.number(), z.string().regex(/^\d+(\.\d+)?$/)]).transform(Number).optional(),
    videoUrl: z.string().optional(),
    thumbnailUrl: z.string().optional(),
    dppName: z.string().optional(),
    dppUrl: z.string().optional(),
    notesPdfUrl: z.string().optional(),
    facultyName: z.string().optional(),
    targetExam: z.string().optional(),
    targetClass: z.string().optional(),
    description: z.string().optional(),
    tags: z.array(z.string()).optional(),
    badge: z.string().optional(),
    status: z.string().optional()
  })
  .passthrough();

const reorderFreeLecturesSchema = z
  .object({
    items: z
      .array(
        z.object({
          id: z.string().trim().min(1),
          order: z.coerce.number().int().min(1)
        })
      )
      .min(1)
      .max(500)
  })
  .strict();

router.get('/', optionalProtect, getFreeLectures);
router.get('/:id', optionalProtect, getFreeLectureById);
router.post(
  '/',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'),
  validate({ body: createFreeLectureSchema }),
  createFreeLecture
);
router.put(
  '/reorder',
  protect,
  authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'),
  validate({ body: reorderFreeLecturesSchema }),
  reorderFreeLectureTracks
);
router.put('/track/:trackId', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'), updateCourseTrack);
router.put('/:id', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER', 'TEACHER'), updateFreeLecture);
router.delete('/track/:trackId', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER'), deleteCourseTrack);
router.delete('/:id', protect, authorize('SUPER_ADMIN', 'ADMIN', 'CMS_MANAGER'), deleteFreeLecture);
router.post('/enforce-5-free', protect, authorize('SUPER_ADMIN', 'ADMIN'), enforce5FreeRule);

export default router;
