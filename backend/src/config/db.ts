import dns from 'dns';
import mongoose from 'mongoose';
import { env } from './env.js';
import { logger } from './logger.js';

// Note: Do NOT enable global mongoose.set('sanitizeFilter', true) — in Mongoose 9 it wraps
// trusted server-side operators ($nin, $ne, $in, $gt, $regex) inside $eq and triggers CastError.
// NoSQL operator injection is blocked at the Express boundary via sanitizeInputs, Zod schemas, and escapeRegex().

// Prioritize IPv4 DNS lookups on Windows (prevents getaddrinfo ENOTFOUND with MongoDB Atlas replica sets)
try {
  if (typeof dns.setDefaultResultOrder === 'function') {
    dns.setDefaultResultOrder('ipv4first');
  }
} catch {
  // ignore
}

// ─────────────────────────────────────────────────────────────────────────────
// SLOW QUERY PROFILER PLUGIN
// Automatically logs queries exceeding threshold (default: 100ms) with execution time
// ─────────────────────────────────────────────────────────────────────────────
const SLOW_QUERY_THRESHOLD_MS = Number(process.env.SLOW_QUERY_THRESHOLD_MS) || 100;

mongoose.plugin((schema: mongoose.Schema) => {
  schema.pre(/^find|count|update|delete/, function (this: any) {
    this._queryStartTime = Date.now();
  });

  schema.post(/^find|count|update|delete/, function (this: any) {
    if (this._queryStartTime) {
      const durationMs = Date.now() - this._queryStartTime;
      if (durationMs > SLOW_QUERY_THRESHOLD_MS) {
        const collectionName = this.model?.collection?.name || 'unknown';
        const operation = this.op || 'query';
        logger.warn(
          {
            collection: collectionName,
            op: operation,
            durationMs,
            thresholdMs: SLOW_QUERY_THRESHOLD_MS
          },
          `[SLOW MONGODB QUERY: ${durationMs}ms] ${collectionName}.${operation}`
        );
      }
    }
  });
});

export interface MongoPoolMetrics {
  maxPoolSize: number;
  minPoolSize: number;
  currentCheckedOut: number;
  peakCheckedOut: number;
  totalCheckouts: number;
  totalCheckins: number;
  totalCheckoutFailures: number;
  waitQueueTimeoutMS: number;
  readyState: number;
  host?: string;
}

const poolMetrics: MongoPoolMetrics = {
  maxPoolSize: Number(process.env.DB_MAX_POOL_SIZE || process.env.MONGO_MAX_POOL_SIZE) || 75,
  minPoolSize: Number(process.env.DB_MIN_POOL_SIZE || process.env.MONGO_MIN_POOL_SIZE) || 15,
  currentCheckedOut: 0,
  peakCheckedOut: 0,
  totalCheckouts: 0,
  totalCheckins: 0,
  totalCheckoutFailures: 0,
  waitQueueTimeoutMS: Number(process.env.DB_WAIT_QUEUE_TIMEOUT_MS) || 15000,
  readyState: 0
};

export const getMongoPoolMetrics = (): MongoPoolMetrics => {
  return {
    ...poolMetrics,
    readyState: mongoose.connection.readyState,
    host: mongoose.connection.host || undefined
  };
};

let isReconnecting = false;
let intentionalDisconnect = false;
let cmapListenersAttached = false;
let shuttingDown = false;

export const setShuttingDown = (value: boolean): void => {
  shuttingDown = value;
};

export const getIsShuttingDown = (): boolean => shuttingDown;

const attachCmapListeners = (client: any) => {
  if (!client || cmapListenersAttached) return;
  cmapListenersAttached = true;

  try {
    client.on('connectionCheckedOut', () => {
      poolMetrics.currentCheckedOut++;
      poolMetrics.totalCheckouts++;
      if (poolMetrics.currentCheckedOut > poolMetrics.peakCheckedOut) {
        poolMetrics.peakCheckedOut = poolMetrics.currentCheckedOut;
      }
    });

    client.on('connectionCheckedIn', () => {
      poolMetrics.currentCheckedOut = Math.max(0, poolMetrics.currentCheckedOut - 1);
      poolMetrics.totalCheckins++;
    });

    client.on('connectionCheckOutFailed', () => {
      poolMetrics.totalCheckoutFailures++;
    });
  } catch {
    // CMAP events not supported in mock environments
  }
};

export interface ConnectDBOptions {
  throwOnFailure?: boolean;
  retryInBackground?: boolean;
}

const registerConnectionListenersOnce = () => {
  if (!mongoose.connection.listeners('error').length) {
    mongoose.connection.on('error', (err) => {
      logger.error({ err: err?.message || err }, '[MongoDB] Connection error occurred');
    });

    mongoose.connection.on('disconnected', () => {
      poolMetrics.readyState = mongoose.connection.readyState;
      if (!intentionalDisconnect && !shuttingDown) {
        logger.warn('[MongoDB] Connection lost. Scheduling reconnection...');
        scheduleReconnect();
      }
    });
  }
};

export const connectDB = async (options?: ConnectDBOptions): Promise<boolean> => {
  intentionalDisconnect = false;
  const throwOnFailure = Boolean(options?.throwOnFailure);
  const retryInBackground = options?.retryInBackground !== false;
  const uri = env.MONGO_URI;

  const tryConnect = async (targetUri: string) => {
    return await mongoose.connect(targetUri, {
      maxPoolSize: poolMetrics.maxPoolSize,
      minPoolSize: poolMetrics.minPoolSize,
      socketTimeoutMS: 45000,
      serverSelectionTimeoutMS: 15000,
      waitQueueTimeoutMS: poolMetrics.waitQueueTimeoutMS,
      maxIdleTimeMS: 30000,
      family: 4,
      retryWrites: true,
      retryReads: true
    });
  };

  registerConnectionListenersOnce();

  try {
    const conn = await tryConnect(uri);
    poolMetrics.host = conn.connection.host;
    poolMetrics.readyState = conn.connection.readyState;
    logger.info(
      { host: conn.connection.host, minPoolSize: poolMetrics.minPoolSize, maxPoolSize: poolMetrics.maxPoolSize },
      '[MongoDB] Connected successfully'
    );

    try {
      const client = conn.connection.getClient();
      attachCmapListeners(client);
    } catch {
      // ignore
    }
    return true;
  } catch (error: any) {
    poolMetrics.readyState = 0;
    logger.error({ err: error?.message || error }, '[MongoDB] Database connection failed');
    if (retryInBackground) {
      scheduleReconnect();
    }
    if (throwOnFailure) {
      throw error;
    }
    return false;
  }
};

const scheduleReconnect = () => {
  if (intentionalDisconnect || process.env.NODE_ENV === 'test') return;
  if (isReconnecting) return;
  isReconnecting = true;
  setTimeout(async () => {
    isReconnecting = false;
    if (!intentionalDisconnect && mongoose.connection.readyState === 0) {
      logger.info('[MongoDB] Retrying database connection...');
      await connectDB();
    }
  }, 5000).unref();
};

export const disconnectDB = async (): Promise<void> => {
  intentionalDisconnect = true;
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    logger.info('[MongoDB] Connection closed successfully');
  }
};

