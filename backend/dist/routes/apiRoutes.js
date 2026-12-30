import { Router } from 'express';
import authRoutes from './authRoutes.js';
import leadRoutes from './leadRoutes.js';
import courseRoutes from './courseRoutes.js';
import cmsRoutes from './cmsRoutes.js';
import paymentRoutes from './paymentRoutes.js';
import uploadRoutes from './uploadRoutes.js';
import lmsVideoRoutes from './lmsVideoRoutes.js';
import reviewRoutes from './reviewRoutes.js';
import analyticsRoutes from './analyticsRoutes.js';
import testSeriesRoutes from './testSeriesRoutes.js';
import dppPyqRoutes from './dppPyqRoutes.js';
import freeLectureRoutes from './freeLectureRoutes.js';
import doubtRoutes from './doubtRoutes.js';
import liveRoutes from './liveRoutes.js';
import couponRoutes from './couponRoutes.js';
import offerRoutes from './offerRoutes.js';
import mathImportRoutes from './mathImportRoutes.js';
import securityRoutes from './securityRoutes.js';
import { getGeminiConfig, updateGeminiConfig } from '../controllers/aiFormatController.js';
import mongoose from 'mongoose';
import os from 'os';
import { getMongoPoolMetrics, getIsShuttingDown } from '../config/db.js';
import { checkRedisHealth, getRedisHealthSummary } from '../config/redis.js';
import { getAllCircuitBreakerSnapshots } from '../utils/circuitBreaker.js';
import { getLatencyMetricsSnapshot } from '../utils/latencyTracker.js';
import { getTracingSummary } from '../middlewares/tracingMiddleware.js';
import { jobQueue } from '../services/jobQueue.js';
import { env } from '../config/env.js';
import { protect, authorize, denyByDefaultApiGate } from '../middlewares/authMiddleware.js';
const router = Router();
// Deny-by-default access control gate: every endpoint not in PUBLIC_API_ALLOWLIST requires valid authentication
router.use(denyByDefaultApiGate);
// Standard Health Check
router.get('/health', (req, res) => {
    res.status(200).json({
        status: 'healthy',
        message: 'DK Academy JEE Backend API is operational',
        redis: getRedisHealthSummary(),
        timestamp: new Date().toISOString()
    });
});
// Liveness probe (process is alive — strictly independent of MongoDB & Redis availability)
router.get('/health/liveness', (req, res) => {
    res.status(200).json({
        status: 'alive',
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString()
    });
});
// Readiness probe (process + database + required distributed Redis ready to accept traffic; 503 during shutdown draining)
router.get('/health/readiness', async (req, res) => {
    if (getIsShuttingDown()) {
        res.status(503).json({
            status: 'shutting_down',
            database: mongoose.connection.readyState === 1 ? 'draining' : 'disconnected',
            dbReadyState: mongoose.connection.readyState,
            redis: {
                ...getRedisHealthSummary(),
                status: 'draining',
                ready: false
            },
            timestamp: new Date().toISOString()
        });
        return;
    }
    const isDbReady = mongoose.connection.readyState === 1;
    const redisHealth = await checkRedisHealth();
    const isRedisRequired = redisHealth.configured || env.NODE_ENV === 'production';
    const isRedisSatisfied = !isRedisRequired || redisHealth.ready;
    if (isDbReady && isRedisSatisfied) {
        res.status(200).json({
            status: 'ready',
            database: 'connected',
            uptimeSeconds: Math.floor(process.uptime()),
            redis: {
                configured: redisHealth.configured,
                status: redisHealth.status,
                ready: redisHealth.ready,
                latencyMs: redisHealth.latencyMs,
                error: redisHealth.error,
                lastCheckedAt: redisHealth.lastCheckedAt
            },
            timestamp: new Date().toISOString()
        });
    }
    else {
        res.status(503).json({
            status: 'degraded',
            database: isDbReady ? 'connected' : 'disconnected',
            dbReadyState: mongoose.connection.readyState,
            redis: {
                configured: redisHealth.configured,
                status: redisHealth.status,
                ready: redisHealth.ready,
                latencyMs: redisHealth.latencyMs,
                error: redisHealth.error,
                lastCheckedAt: redisHealth.lastCheckedAt
            },
            timestamp: new Date().toISOString()
        });
    }
});
// Operational & Cluster Metrics Endpoint (Restricted to verified administrators)
router.get('/health/metrics', protect, authorize('ADMIN', 'SUPER_ADMIN', 'DIRECTOR'), async (req, res) => {
    const mem = process.memoryUsage();
    const pool = getMongoPoolMetrics();
    const redisHealth = await checkRedisHealth();
    const rawRole = String(req.user?.role || '').toUpperCase();
    const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'DIRECTOR'].includes(rawRole);
    const poolSanitized = {
        readyState: pool.readyState,
        maxPoolSize: pool.maxPoolSize,
        minPoolSize: pool.minPoolSize,
        currentCheckedOut: pool.currentCheckedOut,
        peakCheckedOut: pool.peakCheckedOut,
        totalCheckouts: pool.totalCheckouts,
        totalCheckins: pool.totalCheckins,
        totalCheckoutFailures: pool.totalCheckoutFailures,
        waitQueueTimeoutMS: pool.waitQueueTimeoutMS,
        // Database host topology is only revealed to verified administrators
        ...(isAdmin && pool.host ? { host: pool.host } : {})
    };
    res.status(200).json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        worker: {
            pid: process.pid,
            uptimeSeconds: Math.floor(process.uptime()),
            ...(isAdmin ? { nodeVersion: process.version, platform: process.platform } : {})
        },
        ...(isAdmin
            ? {
                system: {
                    freeMemoryMB: Math.round(os.freemem() / 1024 / 1024),
                    totalMemoryMB: Math.round(os.totalmem() / 1024 / 1024),
                    cpuCores: os.cpus().length
                }
            }
            : {}),
        memoryMB: {
            rss: Math.round((mem.rss / 1024 / 1024) * 100) / 100,
            heapTotal: Math.round((mem.heapTotal / 1024 / 1024) * 100) / 100,
            heapUsed: Math.round((mem.heapUsed / 1024 / 1024) * 100) / 100,
            ...(isAdmin ? { external: Math.round((mem.external / 1024 / 1024) * 100) / 100 } : {})
        },
        databasePool: poolSanitized,
        redis: redisHealth,
        jobQueue: await jobQueue.getStats(),
        circuitBreakers: getAllCircuitBreakerSnapshots(),
        latency: getLatencyMetricsSnapshot(),
        tracing: getTracingSummary()
    });
});
// Strict Admin-Only Metrics Route (Guaranteed 401/403 for unauthorized requests)
router.get('/health/admin-metrics', protect, authorize('ADMIN', 'SUPER_ADMIN', 'DIRECTOR'), async (req, res) => {
    const mem = process.memoryUsage();
    const pool = getMongoPoolMetrics();
    const redisHealth = await checkRedisHealth();
    res.status(200).json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        worker: {
            pid: process.pid,
            uptimeSeconds: Math.floor(process.uptime()),
            nodeVersion: process.version,
            platform: process.platform
        },
        system: {
            freeMemoryMB: Math.round(os.freemem() / 1024 / 1024),
            totalMemoryMB: Math.round(os.totalmem() / 1024 / 1024),
            cpuCores: os.cpus().length
        },
        memoryMB: {
            rss: Math.round((mem.rss / 1024 / 1024) * 100) / 100,
            heapTotal: Math.round((mem.heapTotal / 1024 / 1024) * 100) / 100,
            heapUsed: Math.round((mem.heapUsed / 1024 / 1024) * 100) / 100,
            external: Math.round((mem.external / 1024 / 1024) * 100) / 100
        },
        databasePool: pool,
        redis: redisHealth,
        jobQueue: await jobQueue.getStats(),
        circuitBreakers: getAllCircuitBreakerSnapshots(),
        latency: getLatencyMetricsSnapshot(),
        tracing: getTracingSummary()
    });
});
// Mount modular sub-routers
router.use('/auth', authRoutes);
router.use('/leads', leadRoutes);
router.use('/contact', leadRoutes);
router.use('/courses', courseRoutes);
router.use('/test-series', testSeriesRoutes);
router.use('/dpp-pyq', dppPyqRoutes);
router.use('/dpp-pyqs', dppPyqRoutes);
router.use('/free-lectures', freeLectureRoutes);
router.use('/cms', cmsRoutes);
router.use('/payment', paymentRoutes);
router.use('/upload', uploadRoutes);
router.use('/lms', lmsVideoRoutes);
router.use('/reviews', reviewRoutes);
router.use('/doubts', doubtRoutes);
router.use('/live', liveRoutes);
router.use('/analytics', analyticsRoutes);
router.use('/coupons', couponRoutes);
router.use('/offers', offerRoutes);
router.use('/math-import', mathImportRoutes);
router.use('/security', securityRoutes);
// Gemini AI System Configuration (Restricted to SUPER_ADMIN & ADMIN)
router.get('/system/gemini-config', protect, authorize('SUPER_ADMIN', 'ADMIN'), getGeminiConfig);
router.post('/system/gemini-config', protect, authorize('SUPER_ADMIN', 'ADMIN'), updateGeminiConfig);
export default router;
