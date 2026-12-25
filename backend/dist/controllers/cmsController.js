import { CMSConfig } from '../models/CMS.js';
import { broadcastCMSUpdated } from '../sockets/socket.js';
import { cacheGet, cacheSet, cacheDel } from '../config/redis.js';
import { invalidateSeoMetaCache } from '../utils/seoRenderer.js';
const PUBLIC_CMS_KEYS = new Set([
    'navbar',
    'footer',
    'hero_slides',
    'pages',
    'offline_centers',
    'results',
    'classroom',
    'courses',
    'test_series',
    'pyqs',
    'dpp',
    'achievers',
    'announcements',
    'banners',
    'settings'
]);
const CMS_STAFF_ROLES = new Set([
    'SUPER_ADMIN',
    'ADMIN',
    'CMS_MANAGER',
    'TEACHER',
    'AUTHOR',
    'CONTENT_MANAGER',
    'CONTENT_AUTHOR',
    'DIRECTOR'
]);
export const getCMSConfig = async (req, res) => {
    try {
        const type = String(req.params.type);
        if (!PUBLIC_CMS_KEYS.has(type)) {
            if (!req.user) {
                res.status(401).json({ success: false, message: 'Authentication required to access this CMS resource.' });
                return;
            }
            const role = String(req.user.role || '').toUpperCase().replace(/[\s_-]+/g, '_');
            if (!CMS_STAFF_ROLES.has(role)) {
                res.status(403).json({ success: false, message: 'Forbidden: Insufficient permissions for this CMS resource.' });
                return;
            }
        }
        const cacheKey = `cms:${type}`;
        // Try fast retrieval from Redis cache
        const cached = await cacheGet(cacheKey);
        if (cached !== null) {
            res.status(200).json({ success: true, key: type, data: cached });
            return;
        }
        const config = await CMSConfig.findOne({ key: type });
        if (!config) {
            res.status(200).json({ success: true, key: type, data: null });
            return;
        }
        // Cache valid CMS payload for 10 minutes
        await cacheSet(cacheKey, config.data, 600);
        res.status(200).json({ success: true, key: type, data: config.data });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const saveCMSConfig = async (req, res) => {
    try {
        const type = String(req.params.type);
        const { data } = req.body;
        if (data === undefined) {
            res.status(400).json({ success: false, message: 'CMS payload "data" is required' });
            return;
        }
        const config = await CMSConfig.findOneAndUpdate({ key: type }, { key: type, data, updatedAt: new Date() }, { upsert: true, returnDocument: 'after' });
        // Invalidate Redis cache
        await cacheDel(`cms:${type}`);
        if (type === 'pages') {
            await invalidateSeoMetaCache();
        }
        broadcastCMSUpdated(type);
        res.status(200).json({
            success: true,
            message: `CMS configuration for ${type} updated successfully`,
            data: config.data
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
export const resetCMSConfig = async (req, res) => {
    try {
        const type = String(req.params.type);
        await CMSConfig.findOneAndDelete({ key: type });
        // Invalidate Redis cache
        await cacheDel(`cms:${type}`);
        if (type === 'pages') {
            await invalidateSeoMetaCache();
        }
        broadcastCMSUpdated(type);
        res.status(200).json({
            success: true,
            message: `CMS configuration for ${type} reset to defaults`
        });
    }
    catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
