import { Router } from 'express';
import { protect, authorize } from '../middlewares/authMiddleware.js';
import {
  getPublicMaintenanceStatus,
  adminGetSecurityOverview,
  adminBlockIp,
  adminUnblockIp,
  adminWhitelistIp,
  adminDeleteIpRule,
  adminUpdateMaintenanceMode
} from '../controllers/securityController.js';

const router = Router();

// Public maintenance check (allowlisted in PUBLIC_API_ALLOWLIST)
router.get('/maintenance-status', getPublicMaintenanceStatus);

// Admin-only IP Security & Maintenance Controls
const adminOnly = [protect, authorize('SUPER_ADMIN', 'ADMIN', 'DIRECTOR')];

router.get('/admin/overview', ...adminOnly, adminGetSecurityOverview);
router.post('/admin/ip/block', ...adminOnly, adminBlockIp);
router.post('/admin/ip/unblock', ...adminOnly, adminUnblockIp);
router.post('/admin/ip/whitelist', ...adminOnly, adminWhitelistIp);
router.delete('/admin/ip/:ip', ...adminOnly, adminDeleteIpRule);
router.put('/admin/maintenance', ...adminOnly, adminUpdateMaintenanceMode);

export default router;
