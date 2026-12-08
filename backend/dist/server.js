import http from 'http';
import { env } from './config/env.js';
import { app } from './app.js';
import { connectDB, disconnectDB } from './config/db.js';
import { initSocket, getIO } from './sockets/socket.js';
import { initRedis, disconnectRedis } from './config/redis.js';
import { logger } from './config/logger.js';
const PORT = env.PORT;
// Create HTTP server with reverse-proxy-safe keep-alive and header timeouts
// Prevents intermittent 502 Bad Gateway behind LiteSpeed / Nginx / Cloudflare (60s keep-alive)
const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 125000;
// Initialize Socket.io
initSocket(server);
// Start Server and Connect DB
const startServer = () => {
    server.listen(PORT, '0.0.0.0', () => {
        logger.info({ port: PORT, env: env.NODE_ENV }, `[Server] Running on http://0.0.0.0:${PORT} in ${env.NODE_ENV} mode`);
        logger.info({ port: PORT }, `[Socket.io] Realtime gateway active on port ${PORT}`);
        if (typeof process.send === 'function') {
            process.send('ready');
        }
    });
    // Connect to Redis in background
    initRedis().catch((err) => {
        logger.warn({ err: err.message }, '[Redis] Initial connection failed');
    });
    // Connect to DB in background and seed initial data
    connectDB()
        .then(async () => {
        const { seedInitialDatabase } = await import('./config/seedDB.js');
        await seedInitialDatabase();
    })
        .catch((err) => {
        logger.error({ err: err.message }, '[MongoDB] Initial connection failed');
    });
};
// Idempotent graceful shutdown handling (aligned with PM2 kill_timeout: 12000)
let isShuttingDown = false;
const shutdown = async (signal, exitCode = 0) => {
    if (isShuttingDown)
        return;
    isShuttingDown = true;
    logger.info({ signal }, `[Server] Received ${signal}. Starting graceful shutdown...`);
    const forceTimer = setTimeout(() => {
        logger.error('[Server] Graceful shutdown timeout exceeded. Forcing exit.');
        process.exit(1);
    }, 10000);
    forceTimer.unref();
    try {
        const io = getIO();
        if (io) {
            await new Promise((resolve) => {
                io.close(() => resolve());
            }).catch(() => { });
        }
    }
    catch {
        // ignore socket close error
    }
    server.close(async () => {
        logger.info('[Server] HTTP server closed.');
        try {
            await Promise.allSettled([disconnectDB(), disconnectRedis()]);
            clearTimeout(forceTimer);
            process.exit(exitCode);
        }
        catch (err) {
            logger.error({ err }, '[Server] Error during database/redis disconnection');
            process.exit(1);
        }
    });
    // Close idle HTTP keep-alive sockets immediately so server.close() finishes promptly
    if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
    }
};
// Global Crash Protection & Process Guards
process.on('uncaughtException', (err) => {
    logger.fatal({ err: err.message, stack: err.stack }, '[FATAL] Uncaught Exception — initiating graceful restart');
    shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
    logger.error({ reason: reason?.message || String(reason) }, '[UNHANDLED PROMISE REJECTION]');
});
process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
startServer();
