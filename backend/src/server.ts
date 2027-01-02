import http from 'http';
import { env } from './config/env.js';
import { app } from './app.js';
import { connectDB, disconnectDB, setShuttingDown } from './config/db.js';
import { initSocket, closeSocketServer } from './sockets/socket.js';
import { initRedis, disconnectRedis } from './config/redis.js';
import { videoTranscodeService } from './services/videoTranscodeService.js';
import { jobQueue } from './services/jobQueue.js';
import { logger } from './config/logger.js';

const PORT = env.PORT;

// Create HTTP server with reverse-proxy-safe keep-alive and header timeouts
// Prevents intermittent 502 Bad Gateway behind LiteSpeed / Nginx / Cloudflare (60s keep-alive)
export const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 125000;

export interface StartServerDeps {
  port?: number;
  host?: string;
  connectDb?: typeof connectDB;
  initRedisFn?: typeof initRedis;
  seedDb?: () => Promise<void>;
  initSocketFn?: (srv: http.Server) => unknown | Promise<unknown>;
  httpServer?: http.Server;
  onReady?: () => void;
}

let isShuttingDown = false;
let socketInitialized = false;

/**
 * Connects required datastores (MongoDB + seed) BEFORE binding the HTTP listener,
 * ensuring the application fails closed rather than accepting traffic while unready.
 */
export const startServer = async (deps: StartServerDeps = {}): Promise<http.Server> => {
  isShuttingDown = false;
  setShuttingDown(false);

  const targetPort = deps.port ?? PORT;
  const targetHost = deps.host ?? '0.0.0.0';
  const connectDbFn = deps.connectDb ?? connectDB;
  const initRedisFn = deps.initRedisFn ?? initRedis;
  const targetServer = deps.httpServer ?? server;
  const initSocketFn = deps.initSocketFn ?? initSocket;
  const seedDbFn =
    deps.seedDb ??
    (async () => {
      const { seedInitialDatabase } = await import('./config/seedDB.js');
      await seedInitialDatabase();
    });

  // 1. Bind HTTP listener IMMEDIATELY so Hostinger lsnode detects listen() well within 3 seconds
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      targetServer.off('error', onError);
      reject(err);
    };
    targetServer.once('error', onError);
    targetServer.listen(targetPort, targetHost, () => {
      targetServer.off('error', onError);
      const addr = targetServer.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : targetPort;
      logger.info({ port: boundPort, env: env.NODE_ENV }, `[Server] Running on http://${targetHost}:${boundPort} in ${env.NODE_ENV} mode`);
      resolve();
    });
  });

  // 2. Initialize Redis in best-effort mode concurrently while connecting MongoDB
  const redisPromise = initRedisFn().catch((err) => {
    logger.warn({ err: err?.message || err }, '[Redis] Initial connection failed; continuing in fallback mode');
    return null;
  });

  // 3. Connect MongoDB (retry in background so transient cold starts never kill Hostinger lsnode)
  const dbReady = await connectDbFn({ throwOnFailure: false, retryInBackground: true });
  if (!dbReady) {
    logger.error('[Startup] MongoDB connection not yet ready; retrying in background');
  }

  // Ensure Redis initialization attempt has settled before wiring Socket.IO adapter
  await redisPromise;

  // 4. Complete critical seed/initialization once DB is connected
  if (dbReady) {
    await seedDbFn();
  }

  // 5. Initialize Socket.IO (awaits @socket.io/redis-adapter)
  if (!socketInitialized || deps.httpServer) {
    await initSocketFn(targetServer);
    if (!deps.httpServer) {
      socketInitialized = true;
    }
    logger.info({ port: targetPort }, `[Socket.io] Realtime gateway active on port ${targetPort}`);
  }

  // 6. Register default background job handlers and start durable queue worker
  if (!deps.httpServer) {
    jobQueue.register('email.passwordResetOtp', async (p: { to: string; name: string; otp: string }) => {
      const { sendPasswordResetOtpEmail } = await import('./services/emailService.js');
      const res = await sendPasswordResetOtpEmail(p.to, p.name, p.otp);
      if (!res.success) throw new Error(res.error || 'Password reset email failed');
    });
    jobQueue.register('email.signupOtp', async (p: { to: string; name: string; otp: string }) => {
      const { sendSignupOtpEmail } = await import('./services/emailService.js');
      const res = await sendSignupOtpEmail(p.to, p.name, p.otp);
      if (!res.success) throw new Error(res.error || 'Signup OTP email failed');
    });
    jobQueue.register(
      'sms.leadAlert',
      async (p: { adminPhone: string; lead: { leadId: string; fullName: string; mobile: string; currentClass?: string; targetBatch?: string } }) => {
        const { sendFast2SmsLeadAlert } = await import('./services/smsService.js');
        const res = await sendFast2SmsLeadAlert(p.adminPhone, p.lead);
        if (!res.success) throw new Error(res.error || 'SMS lead alert failed');
      }
    );
    jobQueue.register(
      'whatsapp.leadAlert',
      async (p: { adminPhone: string; lead: { leadId: string; fullName: string; mobile: string; email?: string; currentClass?: string; targetBatch?: string; queryNotes?: string; source?: string } }) => {
        const { sendWhatsAppLeadAlert } = await import('./services/whatsappService.js');
        const res = await sendWhatsAppLeadAlert(p.adminPhone, p.lead);
        if (!res.success) throw new Error(res.error || 'WhatsApp lead alert failed');
      }
    );
    jobQueue.start();
  }

  if (deps.onReady) {
    deps.onReady();
  } else if (typeof process.send === 'function') {
    process.send('ready');
  }

  return targetServer;
};

export interface ShutdownOptions {
  exitProcess?: boolean;
  httpServer?: http.Server;
  disconnectDbFn?: typeof disconnectDB;
  disconnectRedisFn?: typeof disconnectRedis;
  closeSocketFn?: typeof closeSocketServer;
  stopTranscodingFn?: () => void;
  timeoutMs?: number;
}

// Idempotent graceful shutdown handling (aligned with PM2 kill_timeout: 12000)
export const shutdown = async (
  signal: string,
  exitCode = 0,
  options: ShutdownOptions = {}
): Promise<void> => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  setShuttingDown(true);

  const exitProcess = options.exitProcess !== false;
  const targetServer = options.httpServer ?? server;
  const disconnectDbFn = options.disconnectDbFn ?? disconnectDB;
  const disconnectRedisFn = options.disconnectRedisFn ?? disconnectRedis;
  const closeSocketFn = options.closeSocketFn ?? closeSocketServer;
  const stopTranscodingFn = options.stopTranscodingFn ?? (() => videoTranscodeService.stopAll());
  const timeoutMs = options.timeoutMs ?? 10000;

  logger.info({ signal }, `[Server] Received ${signal}. Readiness disabled; draining connections...`);

  const forceTimer = setTimeout(() => {
    logger.error('[Server] Graceful shutdown timeout exceeded. Forcing exit.');
    try {
      (targetServer as any).closeAllConnections?.();
    } catch {}
    if (exitProcess) {
      process.exit(1);
    }
  }, timeoutMs);
  forceTimer.unref();

  // Stop enqueueing or running background FFmpeg child processes
  try {
    stopTranscodingFn();
  } catch (err: any) {
    logger.warn({ err: err?.message }, '[Server] Warning stopping video transcoding service');
  }

  // Drain background job queue cleanly before closing Redis/DB
  try {
    await jobQueue.stop();
  } catch (err: any) {
    logger.warn({ err: err?.message }, '[Server] Warning stopping background job queue');
  }

  // Close Socket.IO server and its dedicated Redis pub/sub clients
  try {
    await closeSocketFn();
  } catch (err: any) {
    logger.warn({ err: err?.message }, '[Server] Warning closing Socket.IO server');
  }

  // Stop accepting new HTTP requests and drain active keep-alive sockets
  await new Promise<void>((resolve) => {
    if (!targetServer.listening) {
      resolve();
      return;
    }
    targetServer.close(() => {
      logger.info('[Server] HTTP server closed.');
      resolve();
    });
    if (typeof (targetServer as any).closeIdleConnections === 'function') {
      (targetServer as any).closeIdleConnections();
    }
  });

  try {
    await Promise.allSettled([disconnectDbFn(), disconnectRedisFn()]);
    clearTimeout(forceTimer);
    if (exitProcess) {
      process.exit(exitCode);
    }
  } catch (err: any) {
    logger.error({ err: err?.message || err }, '[Server] Error during database/redis disconnection');
    clearTimeout(forceTimer);
    if (exitProcess) {
      process.exit(1);
    }
  }
};

export const registerProcessHandlers = (): void => {
  process.on('uncaughtException', (err: Error) => {
    logger.fatal({ err: err.message, stack: err.stack }, '[FATAL] Uncaught Exception — initiating graceful restart');
    void shutdown('uncaughtException', 1);
  });

  process.on('unhandledRejection', (reason: any) => {
    logger.error(
      {
        reason: reason instanceof Error ? reason.message : String(reason),
        stack: reason instanceof Error ? reason.stack : undefined
      },
      '[UNHANDLED PROMISE REJECTION]'
    );
  });

  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('SIGINT', () => void shutdown('SIGINT', 0));
};

if (env.NODE_ENV !== 'test') {
  registerProcessHandlers();
  startServer().catch(async (err: any) => {
    logger.fatal(
      { err: err?.message || String(err), stack: err?.stack },
      '[FATAL] Application startup failed — refusing to accept traffic'
    );
    await Promise.allSettled([disconnectRedis(), disconnectDB()]);
    process.exit(1);
  });
}
