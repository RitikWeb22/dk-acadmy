import { z } from 'zod';
import { CMSConfig } from '../models/CMS.js';
import { SecurityRule } from '../models/SecurityRule.js';
import { clearIpRateLimit, extractClientIp, getRecentRateLimitHits, normalizeIp, syncSecurityRulesCache } from '../middlewares/securityMiddleware.js';
import { getIO } from '../sockets/socket.js';
export const MAINTENANCE_CONFIG_KEY = 'site_maintenance_mode';
const DEFAULT_MAINTENANCE = {
    enabled: false,
    title: 'Scheduled Maintenance in Progress',
    message: 'We are upgrading DK Academy to serve you better. All your courses, progress, and test scores are completely safe. Please check back shortly.',
    estimatedBackAt: '',
    updatedAt: '',
    updatedBy: ''
};
let maintenanceCache = null;
const MAINTENANCE_CACHE_TTL_MS = 5000;
export const loadMaintenanceConfig = async (force = false) => {
    const now = Date.now();
    if (!force && maintenanceCache && now - maintenanceCache.fetchedAt < MAINTENANCE_CACHE_TTL_MS) {
        return maintenanceCache.data;
    }
    const doc = await CMSConfig.findOne({ key: MAINTENANCE_CONFIG_KEY }).lean();
    const val = doc?.data || {};
    const data = {
        enabled: Boolean(val.enabled),
        title: typeof val.title === 'string' && val.title.trim() ? val.title.trim() : DEFAULT_MAINTENANCE.title,
        message: typeof val.message === 'string' && val.message.trim() ? val.message.trim() : DEFAULT_MAINTENANCE.message,
        estimatedBackAt: typeof val.estimatedBackAt === 'string' ? val.estimatedBackAt : '',
        updatedAt: typeof val.updatedAt === 'string' ? val.updatedAt : '',
        updatedBy: typeof val.updatedBy === 'string' ? val.updatedBy : ''
    };
    maintenanceCache = { data, fetchedAt: now };
    return data;
};
/**
 * GET /api/v1/security/maintenance-status (Public)
 */
export const getPublicMaintenanceStatus = async (_req, res) => {
    try {
        const config = await loadMaintenanceConfig(false);
        res.json({ success: true, data: config });
    }
    catch {
        res.json({ success: true, data: DEFAULT_MAINTENANCE });
    }
};
/**
 * GET /api/v1/security/admin/overview (Admin only)
 */
export const adminGetSecurityOverview = async (req, res) => {
    try {
        await syncSecurityRulesCache(true);
        const [rules, maintenance] = await Promise.all([
            SecurityRule.find({}).sort({ updatedAt: -1 }).lean(),
            loadMaintenanceConfig(true)
        ]);
        const now = Date.now();
        const formattedRules = rules.map((r) => ({
            id: String(r._id),
            ip: r.ip,
            status: r.status,
            reason: r.reason || '',
            expiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null,
            isExpired: Boolean(r.expiresAt && new Date(r.expiresAt).getTime() <= now),
            hitCount: Number(r.hitCount) || 0,
            lastPath: r.lastPath || '',
            lastSeenAt: r.lastSeenAt ? new Date(r.lastSeenAt).toISOString() : '',
            createdBy: r.createdBy || 'Admin',
            updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : ''
        }));
        const liveHits = getRecentRateLimitHits();
        const callerIp = extractClientIp(req);
        res.json({
            success: true,
            data: {
                callerIp,
                maintenance,
                liveRateLimitedIps: liveHits,
                rules: formattedRules,
                summary: {
                    blockedCount: formattedRules.filter((r) => r.status === 'blocked' && !r.isExpired).length,
                    whitelistedCount: formattedRules.filter((r) => r.status === 'whitelisted').length,
                    liveFlaggedCount: liveHits.length
                }
            }
        });
    }
    catch (err) {
        res.status(500).json({ success: false, message: err?.message || 'Failed to load security overview.' });
    }
};
const ipActionSchema = z.object({
    ip: z.string().min(3).max(80),
    reason: z.string().max(300).optional().default(''),
    durationMinutes: z.coerce.number().int().min(0).max(525600).optional().default(0)
});
/**
 * POST /api/v1/security/admin/ip/block (Admin only)
 */
export const adminBlockIp = async (req, res) => {
    try {
        const parsed = ipActionSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ success: false, message: 'Please provide a valid IP address.' });
            return;
        }
        const ip = normalizeIp(parsed.data.ip);
        if (!ip) {
            res.status(400).json({ success: false, message: 'Invalid IP address.' });
            return;
        }
        const expiresAt = parsed.data.durationMinutes > 0
            ? new Date(Date.now() + parsed.data.durationMinutes * 60_000)
            : null;
        const rule = await SecurityRule.findOneAndUpdate({ ip }, {
            $set: {
                status: 'blocked',
                reason: parsed.data.reason || 'Suspicious activity detected',
                expiresAt,
                createdBy: req.user?.name || req.user?.email || 'Admin',
                lastSeenAt: new Date()
            }
        }, { upsert: true, new: true });
        await syncSecurityRulesCache(true);
        res.json({ success: true, message: `IP ${ip} has been blocked.`, data: rule });
    }
    catch (err) {
        res.status(500).json({ success: false, message: err?.message || 'Failed to block IP.' });
    }
};
/**
 * POST /api/v1/security/admin/ip/unblock (Admin only)
 * Removes any block rule AND clears Redis rate-limit counters for the IP.
 */
export const adminUnblockIp = async (req, res) => {
    try {
        const ip = normalizeIp(String(req.body?.ip || ''));
        if (!ip) {
            res.status(400).json({ success: false, message: 'Invalid IP address.' });
            return;
        }
        await SecurityRule.deleteOne({ ip, status: 'blocked' });
        const clearedKeys = await clearIpRateLimit(ip);
        await syncSecurityRulesCache(true);
        res.json({
            success: true,
            message: `IP ${ip} unblocked and rate limit cleared.`,
            clearedKeys
        });
    }
    catch (err) {
        res.status(500).json({ success: false, message: err?.message || 'Failed to unblock IP.' });
    }
};
/**
 * POST /api/v1/security/admin/ip/whitelist (Admin only)
 */
export const adminWhitelistIp = async (req, res) => {
    try {
        const parsed = ipActionSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ success: false, message: 'Please provide a valid IP address.' });
            return;
        }
        const ip = normalizeIp(parsed.data.ip);
        if (!ip) {
            res.status(400).json({ success: false, message: 'Invalid IP address.' });
            return;
        }
        const rule = await SecurityRule.findOneAndUpdate({ ip }, {
            $set: {
                status: 'whitelisted',
                reason: parsed.data.reason || 'Trusted admin/office IP',
                expiresAt: null,
                createdBy: req.user?.name || req.user?.email || 'Admin',
                lastSeenAt: new Date()
            }
        }, { upsert: true, new: true });
        await clearIpRateLimit(ip);
        await syncSecurityRulesCache(true);
        res.json({ success: true, message: `IP ${ip} added to trusted whitelist.`, data: rule });
    }
    catch (err) {
        res.status(500).json({ success: false, message: err?.message || 'Failed to whitelist IP.' });
    }
};
/**
 * DELETE /api/v1/security/admin/ip/:ip (Admin only)
 */
export const adminDeleteIpRule = async (req, res) => {
    try {
        const ip = normalizeIp(decodeURIComponent(String(req.params.ip || '')));
        if (!ip) {
            res.status(400).json({ success: false, message: 'Invalid IP address.' });
            return;
        }
        await SecurityRule.deleteOne({ ip });
        await clearIpRateLimit(ip);
        await syncSecurityRulesCache(true);
        res.json({ success: true, message: `Rule removed for IP ${ip}.` });
    }
    catch (err) {
        res.status(500).json({ success: false, message: err?.message || 'Failed to remove IP rule.' });
    }
};
const maintenanceSchema = z.object({
    enabled: z.boolean(),
    title: z.string().min(2).max(120).optional(),
    message: z.string().min(2).max(600).optional(),
    estimatedBackAt: z.string().max(120).optional()
});
/**
 * PUT /api/v1/security/admin/maintenance (Admin only)
 */
export const adminUpdateMaintenanceMode = async (req, res) => {
    try {
        const parsed = maintenanceSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ success: false, message: 'Invalid maintenance settings.' });
            return;
        }
        const existing = await loadMaintenanceConfig(true);
        const nextConfig = {
            enabled: parsed.data.enabled,
            title: parsed.data.title?.trim() || existing.title || DEFAULT_MAINTENANCE.title,
            message: parsed.data.message?.trim() || existing.message || DEFAULT_MAINTENANCE.message,
            estimatedBackAt: typeof parsed.data.estimatedBackAt === 'string'
                ? parsed.data.estimatedBackAt.trim()
                : existing.estimatedBackAt,
            updatedAt: new Date().toISOString(),
            updatedBy: req.user?.name || req.user?.email || 'Admin'
        };
        await CMSConfig.findOneAndUpdate({ key: MAINTENANCE_CONFIG_KEY }, { $set: { data: nextConfig, updatedBy: nextConfig.updatedBy } }, { upsert: true, new: true });
        maintenanceCache = { data: nextConfig, fetchedAt: Date.now() };
        try {
            const io = getIO();
            io.emit('maintenance:updated', nextConfig);
        }
        catch {
            // Socket broadcast optional
        }
        res.json({
            success: true,
            message: nextConfig.enabled ? 'Maintenance mode is now ON.' : 'Maintenance mode is now OFF. Site is live.',
            data: nextConfig
        });
    }
    catch (err) {
        res.status(500).json({ success: false, message: err?.message || 'Failed to update maintenance mode.' });
    }
};
