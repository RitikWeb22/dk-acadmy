import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import mongoose from 'mongoose';
import { io as ioClient, type Socket as ClientSocket } from '../../frontend/node_modules/socket.io-client/build/esm/index.js';
import { signAccessToken } from '../src/utils/jwt.js';

import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import {
  initRedis,
  disconnectRedis,
  getRedisClient,
  isRedisReady,
  cacheGet,
  cacheSet,
  cacheDelPattern,
  checkRedisHealth
} from '../src/config/redis.js';
import {
  createDistributedRateLimiter,
  setForceRedisFailurePolicyForTest
} from '../src/middlewares/securityMiddleware.js';
import { createSocketServer } from '../src/sockets/socket.js';
import { liveRoomStore, roomKeys } from '../src/services/liveRoomRedisStore.js';
import { LiveSession } from '../src/models/LiveSession.js';
import { Offer } from '../src/models/Offer.js';
import { DppPyq } from '../src/models/DppPyq.js';
import { TestSeries } from '../src/models/TestSeries.js';
import { CMSConfig } from '../src/models/CMS.js';
import { Course } from '../src/models/Course.js';
import { User } from '../src/models/User.js';
import { Order } from '../src/models/Order.js';
import { Lead } from '../src/models/Lead.js';
import { Review } from '../src/models/Review.js';
import { FreeLecture } from '../src/models/FreeLecture.js';
import { getAllOffers, invalidateOffersCache } from '../src/controllers/offerController.js';
import { getDashboardAnalytics, invalidateAnalyticsCache } from '../src/controllers/analyticsController.js';
import { getAllDppPyq, invalidateDppPyqCache } from '../src/controllers/dppPyqController.js';
import { getAllTestSeries, invalidateTestSeriesCache } from '../src/controllers/testSeriesController.js';
import { resolveRouteMeta, invalidateSeoMetaCache } from '../src/utils/seoRenderer.js';

const RUN_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

function makeMockRes() {
  const out: { statusCode: number; body: any; headers: Record<string, string> } = {
    statusCode: 200,
    body: null,
    headers: {}
  };
  const res: any = {
    setHeader(k: string, v: string) {
      out.headers[k.toLowerCase()] = String(v);
      return res;
    },
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    }
  };
  return { res, out };
}

function signTestJwt(payload: { id: string; role: string; name?: string }) {
  return signAccessToken(payload.id, payload.role, 0);
}

function waitForEvent<T = any>(
  socket: ClientSocket,
  event: string,
  predicate?: (data: T) => boolean,
  timeoutMs = 5000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    const handler = (data: T) => {
      if (predicate && !predicate(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    };
    socket.on(event, handler);
  });
}

describe('Phase 2: Redis & Cluster State Unification', () => {
  const keysToCleanup: string[] = [];

  after(async () => {
    setForceRedisFailurePolicyForTest(false);
    try {
      const c = await initRedis();
      if (c && isRedisReady() && keysToCleanup.length > 0) {
        await c.del(...keysToCleanup).catch(() => {});
      }
      await cacheDelPattern(`*${RUN_ID}*`).catch(() => {});
    } catch {
      // ignore cleanup error
    } finally {
      await disconnectRedis().catch(() => {});
    }
  });

  it('Task 1A: Redis rate limiters share counters across independent worker apps, isolate namespaces, and reset on TTL expiry', async () => {
    const client = await initRedis();
    assert.ok(client && isRedisReady(), 'Real Redis connection is required for Phase 2 tests');

    const sharedPrefix = `rl:p2_shared_${RUN_ID}:`;
    const isolatedPrefix = `rl:p2_other_${RUN_ID}:`;
    const shortTtlPrefix = `rl:p2_ttl_${RUN_ID}:`;

    const buildApp = (prefix: string, windowMs: number, max: number) => {
      const wApp = express();
      wApp.use(
        createDistributedRateLimiter({
          prefix,
          windowMs,
          max,
          failurePolicy: 'fail-closed',
          message: { success: false, message: 'Rate limited in test' }
        })
      );
      wApp.get('/ping', (_req, res) => res.status(200).json({ ok: true }));
      return wApp;
    };

    const workerA = buildApp(sharedPrefix, 15000, 3);
    const workerB = buildApp(sharedPrefix, 15000, 3);
    const workerIsolated = buildApp(isolatedPrefix, 15000, 3);
    const workerShortTtl = buildApp(shortTtlPrefix, 650, 2);

    const srvA = await new Promise<http.Server>((r) => { const s = workerA.listen(0, '127.0.0.1', () => r(s)); });
    const srvB = await new Promise<http.Server>((r) => { const s = workerB.listen(0, '127.0.0.1', () => r(s)); });
    const srvIso = await new Promise<http.Server>((r) => { const s = workerIsolated.listen(0, '127.0.0.1', () => r(s)); });
    const srvTtl = await new Promise<http.Server>((r) => { const s = workerShortTtl.listen(0, '127.0.0.1', () => r(s)); });

    try {
      const portA = (srvA.address() as any).port;
      const portB = (srvB.address() as any).port;
      const portIso = (srvIso.address() as any).port;
      const portTtl = (srvTtl.address() as any).port;

      // 2 hits on Worker A + 1 hit on Worker B = 3/3 allowed
      assert.equal((await fetch(`http://127.0.0.1:${portA}/ping`)).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${portA}/ping`)).status, 200);
      const thirdRes = await fetch(`http://127.0.0.1:${portB}/ping`);
      assert.equal(thirdRes.status, 200);

      // 4th hit on Worker B -> 429 across shared Redis store
      const fourthRes = await fetch(`http://127.0.0.1:${portB}/ping`);
      assert.equal(fourthRes.status, 429, 'Worker B must observe hits recorded by Worker A');

      // Different limiter namespace remains isolated for same client IP
      assert.equal((await fetch(`http://127.0.0.1:${portIso}/ping`)).status, 200);

      // TTL expiry resets key cleanly
      assert.equal((await fetch(`http://127.0.0.1:${portTtl}/ping`)).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${portTtl}/ping`)).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${portTtl}/ping`)).status, 429);
      await new Promise((r) => setTimeout(r, 750));
      assert.equal((await fetch(`http://127.0.0.1:${portTtl}/ping`)).status, 200, 'Expired Redis rate limit key must reset');
    } finally {
      await Promise.all([
        new Promise<void>((r) => srvA.close(() => r())),
        new Promise<void>((r) => srvB.close(() => r())),
        new Promise<void>((r) => srvIso.close(() => r())),
        new Promise<void>((r) => srvTtl.close(() => r()))
      ]);
      await cacheDelPattern(`rl:p2_*_${RUN_ID}:*`).catch(() => {});
    }
  });

  it('Task 1B: Webhook is exempt from globalApiLimiter; Redis failure fails closed on sensitive routes and restores on reconnect', async () => {
    await initRedis();
    setForceRedisFailurePolicyForTest(true);

    const testApp = express();
    testApp.post(
      '/sensitive',
      createDistributedRateLimiter({
        prefix: `rl:p2_sens_${RUN_ID}:`,
        windowMs: 10000,
        max: 2,
        failurePolicy: 'fail-closed',
        message: { success: false, message: 'Too many requests' }
      }),
      (_req, res) => res.status(200).json({ ok: true })
    );
    testApp.get(
      '/public-read',
      createDistributedRateLimiter({
        prefix: `rl:p2_pub_${RUN_ID}:`,
        windowMs: 10000,
        max: 5,
        failurePolicy: 'degraded-pass',
        message: { success: false, message: 'Too many requests' }
      }),
      (_req, res) => res.status(200).json({ ok: true })
    );

    const srvMain = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const srvPolicy = await new Promise<http.Server>((r) => { const s = testApp.listen(0, '127.0.0.1', () => r(s)); });

    try {
      const mainPort = (srvMain.address() as any).port;
      const polPort = (srvPolicy.address() as any).port;

      // Payment webhook must NOT be wrapped by globalApiLimiter (no RateLimit-* headers emitted; rejects unsigned payload via HMAC handler)
      const whRes = await fetch(`http://127.0.0.1:${mainPort}/api/v1/payment/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'payment.captured' })
      });
      assert.notEqual(whRes.status, 429);
      assert.equal(whRes.headers.get('ratelimit-limit'), null, 'Webhook must bypass globalApiLimiter');

      // Simulate Redis outage
      await disconnectRedis();
      assert.equal(isRedisReady(), false);

      // Sensitive route fails closed (503) rather than permitting unrestricted access
      const sensDown = await fetch(`http://127.0.0.1:${polPort}/sensitive`, { method: 'POST' });
      assert.equal(sensDown.status, 503);
      const sensBody = (await sensDown.json()) as any;
      assert.equal(sensBody.code, 'RATE_LIMIT_BACKEND_UNAVAILABLE');

      // Non-sensitive global limiter enters controlled degraded mode without claiming distributed RateLimit headers
      const pubDown = await fetch(`http://127.0.0.1:${polPort}/public-read`);
      assert.equal(pubDown.status, 200);
      assert.equal(pubDown.headers.get('x-ratelimit-status'), 'degraded-redis-unavailable');
      assert.equal(pubDown.headers.get('ratelimit-limit'), null);

      // Reconnect Redis -> distributed rate limiter immediately resumes enforcing shared limits
      const reconnected = await initRedis();
      assert.ok(reconnected && isRedisReady());
      assert.equal((await fetch(`http://127.0.0.1:${polPort}/sensitive`, { method: 'POST' })).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${polPort}/sensitive`, { method: 'POST' })).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${polPort}/sensitive`, { method: 'POST' })).status, 429);
    } finally {
      setForceRedisFailurePolicyForTest(false);
      await Promise.all([
        new Promise<void>((r) => srvMain.close(() => r())),
        new Promise<void>((r) => srvPolicy.close(() => r()))
      ]);
      await cacheDelPattern(`rl:p2_*_${RUN_ID}:*`).catch(() => {});
    }
  });

  it('Task 2: Two independent Socket.IO server instances sync moderation, global slowmode, bans, polls, and deduplicated presence via Redis', async () => {
    await initRedis();
    const roomId = `p2_room_${RUN_ID}`;
    const origFindOne = LiveSession.findOne;
    const origFindOneAndUpdate = LiveSession.findOneAndUpdate;

    (LiveSession as any).findOne = () => ({
      select: () => ({
        lean: async () => null
      })
    });
    (LiveSession as any).findOneAndUpdate = async () => ({});

    const httpA = http.createServer();
    const httpB = http.createServer();
    const handleA = await createSocketServer(httpA, { requireRedisAdapter: true });
    const handleB = await createSocketServer(httpB, { requireRedisAdapter: true });
    assert.equal(handleA.redisAdapterAttached, true);
    assert.equal(handleB.redisAdapterAttached, true);

    await Promise.all([
      new Promise<void>((r) => httpA.listen(0, '127.0.0.1', () => r())),
      new Promise<void>((r) => httpB.listen(0, '127.0.0.1', () => r()))
    ]);

    const portA = (httpA.address() as any).port;
    const portB = (httpB.address() as any).port;

    const teacherToken = signTestJwt({ id: 'teacher_p2_1', role: 'TEACHER', name: 'DK Sir' });
    const student1Token = signTestJwt({ id: 'student_p2_1', role: 'STUDENT', name: 'Aarav' });
    const student2Token = signTestJwt({ id: 'student_p2_2', role: 'STUDENT', name: 'Diya' });

    const socketsToClose: ClientSocket[] = [];
    const connectClient = (port: number, token: string): Promise<ClientSocket> =>
      new Promise((resolve, reject) => {
        const sock = ioClient(`http://127.0.0.1:${port}`, {
          auth: { token },
          transports: ['websocket'],
          forceNew: true
        });
        socketsToClose.push(sock);
        sock.once('connect', () => resolve(sock));
        sock.once('connect_error', reject);
      });

    try {
      const teacherA = await connectClient(portA, teacherToken);
      const student1B = await connectClient(portB, student1Token);
      const student1Tab2A = await connectClient(portA, student1Token);
      const student2B = await connectClient(portB, student2Token);

      const tJoin = waitForEvent(teacherA, 'live_chat:state');
      teacherA.emit('live_chat:join', { roomId, role: 'teacher', name: 'DK Sir' });
      await tJoin;

      const s1JoinB = waitForEvent(student1B, 'live_chat:state');
      const rosterAfterS1 = waitForEvent(
        teacherA,
        'live_room:participants',
        (r: any) => Array.isArray(r?.participants) && r.participants.length === 1
      );
      student1B.emit('live_chat:join', { roomId, role: 'student', name: 'Aarav' });
      await s1JoinB;
      await rosterAfterS1;

      // Second tab of Student 1 joins on Worker A
      const s1Tab2JoinA = waitForEvent(student1Tab2A, 'live_chat:state');
      const rosterAfterTab2 = waitForEvent(
        teacherA,
        'live_room:participants',
        (r: any) => Array.isArray(r?.participants) && r.participants.some((p: any) => p.userId === 'student_p2_1')
      );
      student1Tab2A.emit('live_chat:join', { roomId, role: 'student', name: 'Aarav' });
      await s1Tab2JoinA;
      const roster1 = await rosterAfterTab2;

      // Student 2 joins on Worker B
      const s2JoinB = waitForEvent(student2B, 'live_chat:state');
      const rosterAfterS2 = waitForEvent(
        teacherA,
        'live_room:participants',
        (r: any) => Array.isArray(r?.participants) && r.participants.length === 2
      );
      student2B.emit('live_chat:join', { roomId, role: 'student', name: 'Diya' });
      await s2JoinB;
      const roster2 = await rosterAfterS2;

      // Deduplicated participant check: Student 1 has 2 sockets across A & B, counted once
      const s1Entries1 = roster1.participants.filter((p: any) => p.userId === 'student_p2_1');
      assert.equal(s1Entries1.length, 1, 'Duplicate participant entry created for multi-tab user across workers');
      assert.equal(roster2.viewerCount, 2, 'Total unique student viewers across workers must be 2');

      // 1. Settings sync across workers (Teacher on A -> Student on B)
      const settingsSyncOnB = waitForEvent(student1B, 'live_chat:settings_updated');
      teacherA.emit('live_chat:update_settings', { roomId, allowChat: true, chatDelaySeconds: 5 });
      const syncedSettings = await settingsSyncOnB;
      assert.equal(syncedSettings.chatDelaySeconds, 5);

      // 2. Global slowmode across workers (Student 1 sends on Worker B, immediately blocked on Worker A)
      const msgOnA = waitForEvent(teacherA, 'live_chat:message');
      student1B.emit('live_chat:send', { roomId, message: 'Hello from Worker B' });
      const deliveredMsg = await msgOnA;
      assert.equal(deliveredMsg.message, 'Hello from Worker B');

      const slowRejectOnA = waitForEvent(student1Tab2A, 'live_chat:error');
      student1Tab2A.emit('live_chat:send', { roomId, message: 'Bypass via Worker A' });
      const slowErr = await slowRejectOnA;
      assert.equal(slowErr.code, 'CHAT_SLOW_MODE', 'Slowmode must enforce globally across Socket.IO workers');

      // 3. Cross-worker ban enforcement
      const banOnB = waitForEvent(student1B, 'live_chat:ban_status');
      teacherA.emit('live_chat:ban_user', { roomId, targetUserId: 'student_p2_1', ban: true });
      const banPayload = await banOnB;
      assert.equal(banPayload.isBanned, true);

      const bannedErrOnB = waitForEvent(student1B, 'live_chat:error');
      student1B.emit('live_chat:send', { roomId, message: 'Should be blocked' });
      const bannedErr = await bannedErrOnB;
      assert.equal(bannedErr.code, 'CHAT_BANNED');

      // New socket reconnect onto Worker B sees authoritative banned status
      const student1ReconnectB = await connectClient(portB, student1Token);
      const reconnectState = waitForEvent(student1ReconnectB, 'live_chat:state');
      student1ReconnectB.emit('live_chat:join', { roomId, role: 'student', name: 'Aarav' });
      const stateAfterReconnect = await reconnectState;
      assert.equal(stateAfterReconnect.isBanned, true);

      // 4. Polls across workers + atomic double-vote rejection
      const pollUpdateOnB = waitForEvent(student2B, 'live_poll:updated', (p: any) => Boolean(p?.poll?.id));
      teacherA.emit('live_poll:create', { roomId, question: 'Best chapter?', options: ['Calculus', 'Algebra'] });
      const createdPollEvt = await pollUpdateOnB;
      const pollId = createdPollEvt.poll.id;
      assert.equal(createdPollEvt.poll.question, 'Best chapter?');

      const voteUpdateOnA = waitForEvent(teacherA, 'live_poll:updated', (p: any) => p?.poll?.totalVotes === 1);
      student2B.emit('live_poll:vote', { roomId, pollId, optionId: 'opt_1' });
      const updatedPoll = await voteUpdateOnA;
      assert.equal(updatedPoll.poll.totalVotes, 1);
      assert.equal(updatedPoll.poll.options[0].votes, 1);

      // Same student tries voting again via Worker A
      const s2TabA = await connectClient(portA, student2Token);
      const dupVoteErr = waitForEvent(s2TabA, 'live_poll:error');
      s2TabA.emit('live_poll:vote', { roomId, pollId, optionId: 'opt_2' });
      const dupErrPayload = await dupVoteErr;
      assert.match(dupErrPayload.message, /already voted/i);

      // 5. Partial tab disconnect keeps participant; room cleanup removes Redis keys
      const rosterWaitAfterOneDisconnect = waitForEvent(teacherA, 'live_room:participants');
      student1Tab2A.emit('live_chat:leave', roomId);
      const rosterPostLeave = await rosterWaitAfterOneDisconnect;
      assert.equal(
        rosterPostLeave.participants.some((p: any) => p.userId === 'student_p2_1'),
        true,
        'Student 1 still connected on B & reconnect must remain in roster'
      );

      await liveRoomStore.cleanupRoom(roomId);
      const rk = roomKeys(roomId);
      const redis = getRedisClient()!;
      const existsCount = await redis.exists(rk.settings, rk.banned, rk.participants, rk.polls);
      assert.equal(existsCount, 0, 'Room cleanup must remove Redis live room keys');
    } finally {
      (LiveSession as any).findOne = origFindOne;
      (LiveSession as any).findOneAndUpdate = origFindOneAndUpdate;
      for (const s of socketsToClose) {
        try { s.disconnect(); } catch {}
      }
      await handleA.close();
      await handleB.close();
      await new Promise<void>((r) => httpA.close(() => r()));
      await new Promise<void>((r) => httpB.close(() => r()));
      await cacheDelPattern(`live:room:${roomId}:*`).catch(() => {});
    }
  });

  it('Task 3: Health endpoints report Redis status, latency, readiness degradation on Redis failure, and independent liveness', async () => {
    await initRedis();
    const srv = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const adminToken = signTestJwt({ id: '507f1f77bcf86cd799439011', role: 'ADMIN', name: 'Admin' });
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origUserFindById = User.findById;

    try {
      Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
      (User as any).findById = () => ({
        select: async () => ({
          _id: '507f1f77bcf86cd799439011',
          role: 'ADMIN',
          name: 'Admin',
          isSuspended: false,
          tokenVersion: 0
        })
      });

      const port = (srv.address() as any).port;
      const base = `http://127.0.0.1:${port}`;

      // Probe while Redis connected
      const directHealth = await checkRedisHealth({ force: true });
      assert.equal(directHealth.ready, true);
      assert.equal(directHealth.status, 'connected');
      assert.equal(typeof directHealth.latencyMs, 'number');
      assert.ok(directHealth.lastCheckedAt);

      const readyUpRes = await fetch(`${base}/api/v1/health/readiness`);
      assert.equal(readyUpRes.status, 200);
      const readyUp = (await readyUpRes.json()) as any;
      assert.equal(readyUp.status, 'ready');
      assert.ok(readyUp.redis);
      assert.equal(readyUp.redis.ready, true);
      assert.equal(typeof readyUp.redis.latencyMs, 'number');
      // Sensitive credentials must never leak
      assert.equal(JSON.stringify(readyUp).includes('redis://'), false);
      assert.equal(JSON.stringify(readyUp).includes('rediss://'), false);

      const metricsRes = await fetch(`${base}/api/v1/health/metrics`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(metricsRes.status, 200);
      const metricsBody = (await metricsRes.json()) as any;
      assert.equal(metricsBody.redis.ready, true);

      // Disconnect Redis -> readiness must report 503 degraded while liveness stays 200 alive
      await disconnectRedis();

      const livenessDownRes = await fetch(`${base}/api/v1/health/liveness`);
      assert.equal(livenessDownRes.status, 200, 'Liveness must remain independent of Redis availability');
      const liveBody = (await livenessDownRes.json()) as any;
      assert.equal(liveBody.status, 'alive');

      const readyDownRes = await fetch(`${base}/api/v1/health/readiness`);
      assert.equal(readyDownRes.status, 503, 'Readiness must report 503 when required Redis is down');
      const readyDown = (await readyDownRes.json()) as any;
      assert.equal(readyDown.status, 'degraded');
      assert.equal(readyDown.redis.ready, false);

      // Reconnect Redis restores probe
      await initRedis();
      const recoveredHealth = await checkRedisHealth({ force: true });
      assert.equal(recoveredHealth.ready, true);
    } finally {
      if (origReadyDesc) {
        Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      }
      User.findById = origUserFindById;
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('Task 4: Migrated controller caches serve Redis hits, invalidate on mutations, expire on TTL, and fall back safely when Redis is offline', async () => {
    await initRedis();
    await Promise.all([
      invalidateOffersCache(),
      invalidateAnalyticsCache(),
      invalidateDppPyqCache(),
      invalidateTestSeriesCache(),
      invalidateSeoMetaCache()
    ]);

    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origOfferFind = Offer.find;
    const origDppFind = DppPyq.find;
    const origTsFind = TestSeries.find;
    const origTsCount = TestSeries.countDocuments;
    const origCmsFindOne = CMSConfig.findOne;
    const origCourseFindOne = Course.findOne;
    const origUserCount = User.countDocuments;
    const origUserFind = User.find;
    const origCourseCount = Course.countDocuments;
    const origDppCount = DppPyq.countDocuments;
    const origFlCount = FreeLecture.countDocuments;
    const origLeadCount = Lead.countDocuments;
    const origLeadFind = Lead.find;
    const origOrderFind = Order.find;
    const origReviewAgg = Review.aggregate;
    const origReviewFind = Review.find;

    try {
      Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });

      // 1. OfferController Redis hit/miss & invalidation
      let offerDbCalls = 0;
      (Offer as any).find = () => {
        offerDbCalls += 1;
        return {
          sort: () => ({
            lean: () => ({
              maxTimeMS: async () => [{ _id: 'off1', offerType: 'banner', title: `Offer v${offerDbCalls}`, isActive: true }]
            })
          })
        };
      };

      const o1 = makeMockRes();
      await getAllOffers({} as any, o1.res);
      assert.equal(o1.out.statusCode, 200);
      assert.equal(o1.out.body.fromCache, undefined);
      assert.equal(offerDbCalls, 1);

      const o2 = makeMockRes();
      await getAllOffers({} as any, o2.res);
      assert.equal(o2.out.statusCode, 200);
      assert.equal(o2.out.body.fromCache, true);
      assert.equal(offerDbCalls, 1, 'Second read must be served from Redis across workers');

      await invalidateOffersCache();
      const o3 = makeMockRes();
      await getAllOffers({} as any, o3.res);
      assert.equal(o3.out.body.fromCache, undefined);
      assert.equal(offerDbCalls, 2, 'Invalidated cache must re-query MongoDB');

      // 2. AnalyticsController Redis cache + invalidation
      let analyticsDbCalls = 0;
      (User as any).countDocuments = () => ({ maxTimeMS: async () => { analyticsDbCalls += 1; return 10; } });
      (Course as any).countDocuments = () => ({ maxTimeMS: async () => 5 });
      (TestSeries as any).countDocuments = () => ({ maxTimeMS: async () => 3 });
      (DppPyq as any).countDocuments = () => ({ maxTimeMS: async () => 4 });
      (FreeLecture as any).countDocuments = () => ({ maxTimeMS: async () => 6 });
      (Lead as any).countDocuments = () => ({ maxTimeMS: async () => 2 });
      (Order as any).find = () => ({ select: () => ({ lean: () => ({ maxTimeMS: async () => [] }) }) });
      (Review as any).aggregate = () => ({ option: async () => [] });
      (User as any).find = () => ({ sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [] }) }) }) });
      (Lead as any).find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
      (Review as any).find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });

      const a1 = makeMockRes();
      await getDashboardAnalytics({ query: { timeRange: '30d' } } as any, a1.res);
      assert.equal(a1.out.statusCode, 200);
      assert.equal(analyticsDbCalls, 2); // totalStudents + totalTeachers

      const a2 = makeMockRes();
      await getDashboardAnalytics({ query: { timeRange: '30d' } } as any, a2.res);
      assert.equal(a2.out.statusCode, 200);
      assert.equal(a2.out.body.fromCache, true);
      assert.equal(analyticsDbCalls, 2, 'Cached analytics must not re-run DB aggregations');

      await invalidateAnalyticsCache();
      const a3 = makeMockRes();
      await getDashboardAnalytics({ query: { timeRange: '30d' } } as any, a3.res);
      assert.equal(a3.out.body.fromCache, undefined);
      assert.equal(analyticsDbCalls, 4);

      // 3. DppPyqController Redis cache + invalidation
      let dppCalls = 0;
      (DppPyq as any).find = () => ({
        sort: () => ({
          lean: () => ({
            maxTimeMS: async () => {
              dppCalls += 1;
              return [{ id: 'dpp-1', title: `DPP Set ${dppCalls}`, status: 'Published' }];
            }
          })
        })
      });
      const d1 = makeMockRes();
      await getAllDppPyq({ query: {} } as any, d1.res);
      assert.equal(d1.out.statusCode, 200);
      assert.equal(dppCalls, 1);

      const d2 = makeMockRes();
      await getAllDppPyq({ query: {} } as any, d2.res);
      assert.equal(d2.out.statusCode, 200);
      assert.equal(dppCalls, 1);

      await invalidateDppPyqCache();
      const d3 = makeMockRes();
      await getAllDppPyq({ query: {} } as any, d3.res);
      assert.equal(dppCalls, 2);

      // 4. TestSeriesController anonymous listing cache + invalidation
      let tsCalls = 0;
      (TestSeries as any).find = () => ({
        lean: () => ({
          maxTimeMS: async () => {
            tsCalls += 1;
            return [{ id: 'ts-1', title: 'Mock 1', status: 'Published' }];
          }
        })
      });
      (CMSConfig as any).findOne = () => ({ lean: async () => ({ key: 'test_series_initialized', data: true }) });

      const ts1 = makeMockRes();
      await getAllTestSeries({ query: { examType: 'JEE Main', status: 'Published' } } as any, ts1.res);
      assert.equal(ts1.out.statusCode, 200);
      assert.equal(tsCalls, 1);

      const ts2 = makeMockRes();
      await getAllTestSeries({ query: { examType: 'JEE Main', status: 'Published' } } as any, ts2.res);
      assert.equal(ts2.out.statusCode, 200);
      assert.equal(tsCalls, 1);

      await invalidateTestSeriesCache();
      const ts3 = makeMockRes();
      await getAllTestSeries({ query: { examType: 'JEE Main', status: 'Published' } } as any, ts3.res);
      assert.equal(tsCalls, 2);

      // 5. seoRenderer.resolveRouteMeta Redis cache + invalidation
      let courseSeoCalls = 0;
      (Course as any).findOne = () => ({
        select: () => ({
          lean: async () => {
            courseSeoCalls += 1;
            return { slug: `jee-rankers-${RUN_ID}`, title: `Rankers v${courseSeoCalls}`, description: 'Top JEE batch' };
          }
        })
      });
      const coursePath = `/courses/jee-rankers-${RUN_ID}`;
      const seo1 = await resolveRouteMeta(coursePath);
      assert.match(seo1.title, /Rankers v1/);
      const seo2 = await resolveRouteMeta(coursePath);
      assert.match(seo2.title, /Rankers v1/);
      assert.equal(courseSeoCalls, 1);

      await invalidateSeoMetaCache([coursePath]);
      const seo3 = await resolveRouteMeta(coursePath);
      assert.match(seo3.title, /Rankers v2/);
      assert.equal(courseSeoCalls, 2);

      // 6. TTL expiry check + graceful fallback when Redis is disconnected
      const ttlKey = `test:ttl:${RUN_ID}`;
      keysToCleanup.push(ttlKey);
      await cacheSet(ttlKey, { ok: 1 }, 1);
      assert.deepEqual(await cacheGet(ttlKey), { ok: 1 });
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal(await cacheGet(ttlKey), null, 'Cache entry must expire after Redis TTL');

      await disconnectRedis();
      const oFallback = makeMockRes();
      await getAllOffers({} as any, oFallback.res);
      assert.equal(oFallback.out.statusCode, 200);
      assert.equal(offerDbCalls, 3, 'When Redis is unavailable, read-through falls back cleanly to DB');
    } finally {
      if (origReadyDesc) {
        Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      }
      Offer.find = origOfferFind;
      DppPyq.find = origDppFind;
      TestSeries.find = origTsFind;
      TestSeries.countDocuments = origTsCount;
      CMSConfig.findOne = origCmsFindOne;
      Course.findOne = origCourseFindOne;
      User.countDocuments = origUserCount;
      User.find = origUserFind;
      Course.countDocuments = origCourseCount;
      DppPyq.countDocuments = origDppCount;
      FreeLecture.countDocuments = origFlCount;
      Lead.countDocuments = origLeadCount;
      Lead.find = origLeadFind;
      Order.find = origOrderFind;
      Review.aggregate = origReviewAgg;
      Review.find = origReviewFind;
    }
  });
});
