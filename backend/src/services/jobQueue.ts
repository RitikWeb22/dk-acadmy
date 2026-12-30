import crypto from 'crypto';
import { getRedisClient, isRedisReady } from '../config/redis.js';
import { logger } from '../config/logger.js';

export interface JobEnvelope<TPayload = any> {
  id: string;
  name: string;
  payload: TPayload;
  attempts: number;
  maxAttempts: number;
  backoffMs: number;
  enqueuedAt: string;
  lastError?: string;
}

export type JobHandler<TPayload = any> = (payload: TPayload, job: JobEnvelope<TPayload>) => Promise<void>;

export interface EnqueueOptions {
  /** Custom job ID (useful for deduplication) */
  jobId?: string;
  /** Maximum retry attempts before moving to dead-letter queue (default: 3) */
  maxAttempts?: number;
  /** Base exponential backoff delay in ms (default: 1000) */
  backoffMs?: number;
}

const QUEUE_KEY = 'dk:jobs:pending';
const DELAYED_KEY = 'dk:jobs:delayed';
const DEAD_LETTER_KEY = 'dk:jobs:dead';
const MAX_DEAD_LETTER_ITEMS = 500;
const MAX_MEMORY_QUEUE_SIZE = 1000;

/**
 * Lightweight, zero-dependency Redis-backed background job queue.
 * - Uses Redis Lists + Sorted Set for durable cross-worker processing & delayed retries.
 * - Automatically falls back to a bounded in-memory queue when Redis is not configured/ready.
 * - Supports exponential backoff retries, dead-letter queue, concurrency limiting, and graceful drain.
 */
class BackgroundJobQueue {
  private readonly handlers = new Map<string, JobHandler>();
  private readonly memoryQueue: JobEnvelope[] = [];
  private readonly memoryTimers = new Set<ReturnType<typeof setTimeout>>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private activeCount = 0;
  private readonly concurrency = Math.max(1, Number(process.env.JOB_QUEUE_CONCURRENCY || 4));
  private stopping = false;
  private started = false;

  // Lightweight process metrics
  private totalEnqueued = 0;
  private totalCompleted = 0;
  private totalFailed = 0;
  private totalDeadLettered = 0;

  public register<TPayload = any>(name: string, handler: JobHandler<TPayload>): void {
    this.handlers.set(name, handler as JobHandler);
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;

    this.pollTimer = setInterval(() => {
      if (this.stopping) return;
      void this.drainTick();
    }, 500);
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref();
    }
    logger.info({ concurrency: this.concurrency }, '[JobQueue] Background job queue started');
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.memoryTimers) {
      clearTimeout(timer);
    }
    this.memoryTimers.clear();

    // Wait briefly (up to 4s) for in-flight jobs to finish gracefully
    const deadline = Date.now() + 4000;
    while (this.activeCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    this.started = false;
    logger.info({ remainingActive: this.activeCount }, '[JobQueue] Background job queue stopped');
  }

  public async enqueue<TPayload = any>(
    name: string,
    payload: TPayload,
    options: EnqueueOptions = {}
  ): Promise<string> {
    if (!this.handlers.has(name)) {
      logger.warn({ jobName: name }, '[JobQueue] Enqueueing job with no registered handler in this worker');
    }

    const job: JobEnvelope<TPayload> = {
      id: options.jobId || `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      name,
      payload,
      attempts: 0,
      maxAttempts: Math.max(1, options.maxAttempts ?? 3),
      backoffMs: Math.max(250, options.backoffMs ?? 1000),
      enqueuedAt: new Date().toISOString()
    };

    this.totalEnqueued++;
    const client = getRedisClient();

    if (isRedisReady() && client) {
      try {
        await client.rpush(QUEUE_KEY, JSON.stringify(job));
        if (this.started && !this.stopping) {
          setImmediate(() => void this.drainTick());
        }
        return job.id;
      } catch (err: any) {
        logger.warn({ err: err?.message, jobId: job.id }, '[JobQueue] Redis enqueue failed; falling back to memory');
      }
    }

    if (this.memoryQueue.length >= MAX_MEMORY_QUEUE_SIZE) {
      this.memoryQueue.shift();
      logger.warn('[JobQueue] In-memory queue cap reached; dropped oldest job');
    }
    this.memoryQueue.push(job);
    if (this.started && !this.stopping) {
      setImmediate(() => void this.drainTick());
    }
    return job.id;
  }

  private async promoteDelayedJobs(): Promise<void> {
    const client = getRedisClient();
    if (!isRedisReady() || !client) return;
    try {
      const now = Date.now();
      const dueRaw = await client.zrangebyscore(DELAYED_KEY, 0, now, 'LIMIT', 0, 20);
      if (dueRaw.length === 0) return;

      const pipeline = client.multi();
      for (const raw of dueRaw) {
        pipeline.zrem(DELAYED_KEY, raw);
        pipeline.rpush(QUEUE_KEY, raw);
      }
      await pipeline.exec();
    } catch {
      // Non-fatal; will retry on next poll tick
    }
  }

  private async popNextJob(): Promise<JobEnvelope | null> {
    const client = getRedisClient();
    if (isRedisReady() && client) {
      try {
        const raw = await client.lpop(QUEUE_KEY);
        if (raw) return JSON.parse(raw) as JobEnvelope;
      } catch {
        // Fallback to memory queue below
      }
    }
    return this.memoryQueue.shift() ?? null;
  }

  private async drainTick(): Promise<void> {
    if (this.stopping) return;
    await this.promoteDelayedJobs();

    while (!this.stopping && this.activeCount < this.concurrency) {
      const job = await this.popNextJob();
      if (!job) break;
      this.activeCount++;
      void this.executeJob(job).finally(() => {
        this.activeCount--;
      });
    }
  }

  private async executeJob(job: JobEnvelope): Promise<void> {
    const handler = this.handlers.get(job.name);
    if (!handler) {
      job.lastError = `No handler registered for job "${job.name}"`;
      await this.moveToDeadLetter(job);
      return;
    }

    job.attempts++;
    try {
      await handler(job.payload, job);
      this.totalCompleted++;
    } catch (err: any) {
      this.totalFailed++;
      const message = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
      job.lastError = message;

      if (job.attempts < job.maxAttempts) {
        const delayMs = job.backoffMs * Math.pow(2, job.attempts - 1);
        logger.warn(
          { jobId: job.id, jobName: job.name, attempt: job.attempts, maxAttempts: job.maxAttempts, delayMs, err: message },
          '[JobQueue] Job failed; scheduling retry with backoff'
        );
        await this.scheduleRetry(job, delayMs);
      } else {
        logger.error(
          { jobId: job.id, jobName: job.name, attempts: job.attempts, err: message },
          '[JobQueue] Job exhausted retries; moving to dead-letter queue'
        );
        await this.moveToDeadLetter(job);
      }
    }
  }

  private async scheduleRetry(job: JobEnvelope, delayMs: number): Promise<void> {
    const client = getRedisClient();
    if (isRedisReady() && client) {
      try {
        await client.zadd(DELAYED_KEY, Date.now() + delayMs, JSON.stringify(job));
        return;
      } catch {
        // Fallback to in-memory timer
      }
    }
    const timer = setTimeout(() => {
      this.memoryTimers.delete(timer);
      if (!this.stopping) {
        this.memoryQueue.push(job);
        void this.drainTick();
      }
    }, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.memoryTimers.add(timer);
  }

  private async moveToDeadLetter(job: JobEnvelope): Promise<void> {
    this.totalDeadLettered++;
    const client = getRedisClient();
    if (isRedisReady() && client) {
      try {
        await client.lpush(DEAD_LETTER_KEY, JSON.stringify(job));
        await client.ltrim(DEAD_LETTER_KEY, 0, MAX_DEAD_LETTER_ITEMS - 1);
      } catch {
        // Already logged above
      }
    }
  }

  public async getStats() {
    const client = getRedisClient();
    let pendingRedis = 0;
    let delayedRedis = 0;
    let deadLetterRedis = 0;

    if (isRedisReady() && client) {
      try {
        [pendingRedis, delayedRedis, deadLetterRedis] = await Promise.all([
          client.llen(QUEUE_KEY),
          client.zcard(DELAYED_KEY),
          client.llen(DEAD_LETTER_KEY)
        ]);
      } catch {
        // Ignore metrics read errors
      }
    }

    return {
      backend: isRedisReady() ? 'redis' : 'memory',
      running: this.started && !this.stopping,
      concurrency: this.concurrency,
      active: this.activeCount,
      pending: pendingRedis + this.memoryQueue.length,
      delayed: delayedRedis,
      deadLetter: deadLetterRedis,
      totals: {
        enqueued: this.totalEnqueued,
        completed: this.totalCompleted,
        failed: this.totalFailed,
        deadLettered: this.totalDeadLettered
      }
    };
  }
}

export const jobQueue = new BackgroundJobQueue();
