import { Router } from 'express';
import { getDashboardAnalytics } from '../controllers/analyticsController.js';
import { protect, authorize } from '../middlewares/authMiddleware.js';

const router = Router();

// Executive financial & dashboard analytics (H-14: strictly ADMIN / SUPER_ADMIN)
router.get('/', protect, authorize('SUPER_ADMIN', 'ADMIN'), getDashboardAnalytics);

export default router;
