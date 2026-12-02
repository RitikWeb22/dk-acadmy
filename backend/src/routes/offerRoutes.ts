import { Router } from 'express';
import {
  getAllOffers,
  createOrUpdateOffer,
  toggleOfferStatus,
  deleteOffer
} from '../controllers/offerController.js';
import { protect, authorize } from '../middlewares/authMiddleware.js';

const router = Router();

// Public: Get active offers for website header, popups, and discounts
router.get('/', getAllOffers);

// Protected: Strictly ADMIN / SUPER_ADMIN manage site-wide offers (H-14)
router.post('/', protect, authorize('SUPER_ADMIN', 'ADMIN'), createOrUpdateOffer);
router.patch('/:id/toggle', protect, authorize('SUPER_ADMIN', 'ADMIN'), toggleOfferStatus);
router.delete('/:id', protect, authorize('SUPER_ADMIN', 'ADMIN'), deleteOffer);

export default router;

