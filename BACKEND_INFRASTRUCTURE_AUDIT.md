# DK Academy JEE — Complete Production Database & Backend Infrastructure Audit

**Audit Type:** Read-Only Architecture, Database, Caching, Performance, Scalability, Security & Observability Audit  
**Codebase Scope:** Root entry points, PM2 configuration, and `backend/src/**` (Node.js + Express 5 + TypeScript + Mongoose 9 + ioredis + Socket.IO 4)  
**Secrets & Credentials Policy:** No credentials, API keys, database URIs, or secrets are exposed in this report.

---

## A. Executive Summary

The DK Academy JEE backend is a TypeScript/ESM Node.js application built on Express 5 (`^5.3.0`), Mongoose 9 (`^9.11.3`), `ioredis` (`^6.0.0`), and Socket.IO 4 (`^4.8.4`), packaged for unified deployment with a React/Vite frontend and orchestrated via PM2 (`ecosystem.config.cjs`).

Overall, the codebase shows strong security intent in several core areas (deny-by-default API gate, JWT purpose/issuer/audience enforcement with token versioning, Razorpay server-side price verification + HMAC timing-safe signatures + webhook idempotency, magic-byte & macro upload scanning, and Pino log redaction). However, **significant gaps exist between what is configured/implemented and what is production-hardened for high-concurrency traffic**:

1. **MongoDB Pooling & Indexing:** Connection pooling (`maxPoolSize: 75`, `minPoolSize: 15`, `maxIdleTimeMS: 30000`, `waitQueueTimeoutMS: 15000`, `serverSelectionTimeoutMS: 15000`) is implemented in `backend/src/config/db.ts` and instrumented with CMAP events, but has **not** been verified under live production load. At the schema level, **18 models contain duplicate/redundant indexes** (increasing write amplification and RAM footprint), while critical query paths—such as date-range `Order` analytics (`createdAt`), public `Review` sorting (`{ status: 1, createdAt: -1 }`), student `Doubt` filtering (`{ studentId: 1, createdAt: -1 }`), and `TestSubmission` email/submission sorting—lack targeted compound indexes.
2. **Redis Integration vs. Partial Adoption:** Redis is implemented in `backend/src/config/redis.ts` and wired into `cmsController`, `courseController`, `authController` (refresh JTI replay, signup OTP, Firebase replay), `seoRenderer` (sitemap only), and `@socket.io/redis-adapter`. However, **Redis is NOT used** for API rate limiting (all 10 rate limiters use in-memory `MemoryStore`), executive analytics caching, offers caching, DPP/PYQ caching, Socket.IO live classroom state (`liveRoomsState`), `authMiddleware` user lookups, or HLS playback session checks. Moreover, `REDIS_URL` is configured in `backend/.env`, but live Redis connectivity in production is **unverified** and Redis health is completely absent from `/health/readiness` and `/health/metrics`.
3. **Express 5 NoSQL Query Sanitizer Bypass (Critical Security Bug):** `backend/src/middlewares/securityMiddleware.ts` calls `sanitizeObject(req.query)` assuming Express 4 mutable `req.query` behavior. In Express 5 (`express@^5.3.0`), `req.query` is an uncached getter (`node_modules/express/lib/request.js:230-241`) that re-parses the query string on every access. Mutating the returned object without shadowing `req.query` via `Object.defineProperty` leaves `req.query` **unsanitized** for every route that does not run Zod query validation (including public `GET /api/v1/test-series`).
4. **Heavy Concurrency & Hostinger VPS Bottlenecks:** Unpaginated catalog endpoints returning embedded question/curriculum arrays (`Course`, `TestSeries`, `DppPyq`), synchronous `fs.*Sync` calls on HLS video chunk assembly and segment streaming, per-segment MongoDB `PlaybackSession` lookups, in-memory FFmpeg transcoding queues (`videoTranscodeService.ts`), in-memory Socket.IO live room state, and serving 720p/480p/360p HLS segments directly from Node.js/local disk make the backend **not ready for 1,000–5,000 concurrent users** without targeted refactoring.

---

## B. Feature Status Matrix

| Feature | Current Status | Evidence | Required Action | Priority |
|---|---|---|---|---|
| **MongoDB Connection Pooling** | **IMPLEMENTED BUT NOT VERIFIED** | Configured in `backend/src/config/db.ts` (`maxPoolSize: 75`, `minPoolSize: 15`, `maxIdleTimeMS: 30000`, `serverSelectionTimeoutMS: 15000`, `waitQueueTimeoutMS: 15000`) and `ecosystem.config.cjs`; CMAP metrics exposed on `/health/metrics`. Live Atlas connection saturation and cluster pool limits under load are untested. | Align `PM2_INSTANCES × DB_MAX_POOL_SIZE` with actual MongoDB Atlas tier limit; verify via k6 load test against staging/Atlas. | **P1** |
| **MongoDB Indexing** | **PARTIALLY IMPLEMENTED** | Indexes exist across models (`User`, `Course`, `Order`, `TestSeries`, `TestSubmission`, `DppPyq`, etc.), but **18+ models have duplicate indexes** (e.g., `unique: true` + `index: true` or prefix-redundant single-field indexes) and key queries (`Order` date range, `Review` status+date, `Doubt` studentId+date, `TestSubmission` studentId+submittedAt) miss optimal indexes. | Remove duplicate index declarations; add missing compound indexes; eliminate unanchored `$regex` queries on indexed fields. | **P1** |
| **Redis Caching** | **PARTIALLY IMPLEMENTED** | `cacheGet`/`cacheSet`/`cacheDel` actively used in `cmsController.ts`, `courseController.ts`, `authController.ts`, `freeLectureController.ts`, `liveController.ts`, and `seoRenderer.ts` (sitemap). Ignored by `analyticsController.ts`, `offerController.ts`, `dppPyqController.ts`, `testSeriesController.ts`, `authMiddleware.ts`, and `lmsVideoController.ts`. Runtime connectivity not verified. | Migrate in-memory caches (`analytics`, `offers`, `dppPyq`) and `PlaybackSession`/`User` hot lookups to Redis; implement `testSeries` cache and `resolveRouteMeta` caching. | **P1** |
| **Redis Connection Management** | **IMPLEMENTED BUT NOT VERIFIED** | `backend/src/config/redis.ts` initializes a singleton `ioredis` client with `retryStrategy` (cap 3s), `maxRetriesPerRequest: 3`, `enableReadyCheck: true`, graceful `quit()`, and silent fallback. `socket.ts` creates 2 additional pub/sub clients. `REDIS_URL` is set in `backend/.env`, but live ping/failover and `/health` reporting are missing/unverified. | Expose Redis status & ping latency in `/health/readiness` and `/health/metrics`; verify live connection and failover behavior. | **P0** |
| **API Rate Limiting** | **PARTIALLY IMPLEMENTED** | `express-rate-limit` is mounted globally (`globalApiLimiter`: 1000/15m) and on auth/OTP/payment/AI/upload/lead routes, plus per-socket sliding window in `socket.ts`. **However, all HTTP limiters use in-memory `MemoryStore`** (not Redis), breaking consistency across PM2 cluster workers and resets. | Replace default `MemoryStore` with `rate-limit-redis` backed by the shared `ioredis` client; exempt or separately limit `/payment/webhook`. | **P0** |
| **Database Monitoring** | **PARTIALLY IMPLEMENTED** | Slow-query profiler plugin (`>100ms`) in `db.ts:25-48` and CMAP pool counters in `db.ts:87-111` + `apiRoutes.ts:70-144`. **Missing:** `.aggregate()` slow-query hooks, Redis metrics, Sentry/APM, Prometheus metrics, and event-loop lag tracking. | Add `pre/post('aggregate')` slow-query hooks, Redis metrics, event-loop lag (`monitorEventLoopDelay`), and error tracking (Sentry). | **P1** |
| **Graceful Shutdown** | **IMPLEMENTED BUT NOT VERIFIED** | `backend/src/server.ts:49-87` traps `SIGTERM`, `SIGINT`, `uncaughtException`, closes Socket.IO, closes HTTP server + `closeIdleConnections()`, and disconnects MongoDB + Redis with a 10s force timer (`kill_timeout: 12000` in PM2). `unhandledRejection` does not trigger shutdown; FFmpeg child processes are not explicitly drained on shutdown. | Track active FFmpeg child processes on shutdown; add readiness drain delay (`isShuttingDown` -> 503 on `/health/readiness`) before closing server. | **P1** |
| **Background Jobs** | **PARTIALLY IMPLEMENTED** | FFmpeg HLS transcoding (`videoTranscodeService.ts`) uses an **in-memory array queue** per worker (lost on crash/restart). Scheduled test auto-publishing (`testSeriesController.ts:1040`) uses `setInterval` (30s) + MongoDB `DistributedLock`. No BullMQ/Redis job queue exists. | Move video transcoding and heavy PDF/DOCX extraction to a durable Redis-backed queue (BullMQ) with dedicated worker concurrency. | **P1** |
| **Socket.IO Scalability** | **PARTIALLY IMPLEMENTED** | `@socket.io/redis-adapter` is wired in `socket.ts:193-218` when `REDIS_URL` is set, and `maxHttpBufferSize` (1MB) + per-socket rate limiting are active. **However, `liveRoomsState` (chat settings, slow mode, banned users, active polls, viewer roster) is stored in local process RAM**, causing split-brain state across PM2 workers. | Store live room moderation state, polls, slow-mode timestamps, and viewer presence in Redis hashes/sets; await Redis adapter attachment before listening. | **P0** |
| **API Performance** | **PARTIALLY IMPLEMENTED** | `.lean()`, `compression` (gzip/deflate), `etag`, `keepAliveTimeout` (65s), and `maxTimeMS` are used in several places. **Major gaps:** Express 5 `req.query` sanitizer bug, unpaginated heavy endpoints returning full embedded question/curriculum arrays, sync `fs` calls in HLS streaming & chunk reassembly, `PlaybackSession` DB query per `.ts` segment, and `Order` full-collection aggregations. | Enforce default pagination & field projections on list endpoints; remove sync `fs.*Sync` from request paths; cache HLS playback sessions in Redis; optimize `Order` analytics aggregations. | **P1** |
| **Security** | **PARTIALLY IMPLEMENTED** | Strong JWT (`HS256`, `iss`, `aud`, `purpose`, `tv`), Razorpay HMAC + server lookup + webhook idempotency, Helmet CSP/HSTS, file magic-byte/macro validation, SSRF redirect validation, and deny-by-default gate. **Critical flaws:** Express 5 `req.query` NoSQL sanitizer bypass (`securityMiddleware.ts:112`), runtime `.env` mutation (`aiFormatController.ts:107`), `console.*` bypassing Pino redaction, and `ModSecurity` disabled in `.htaccess`. | Fix `req.query` sanitization for Express 5 immediately (`Object.defineProperty`); remove runtime `.env` file writes; enforce Zod validation on `uploadChunk`; replace `console.*` with `logger`. | **P0** |

---

## C. MongoDB Detailed Findings

### 1. Connection Architecture & Pool Configuration
- **Driver & ODM:** Mongoose `^9.11.3` (`backend/package.json:51`). Native `mongodb` `^6.0.0` is listed in root `package.json:17` and `backend/package.json:50`, and only referenced inside Hostinger startup wrappers `db.js` and `backend/db.js` (lines 5–12) before importing `./backend/dist/server.js`.
- **Single Connection Per Worker:** `connectDB()` in `backend/src/config/db.ts:113-162` calls `mongoose.connect(targetUri, options)` once per process, invoked in the background by `backend/src/server.ts:37-44`. No `mongoose.createConnection()` calls exist anywhere in `backend/src/`. Standalone CLI scripts (`backend/src/utils/reconcileFinances.ts:176`, `backend/scripts/backup-mongodb.js:70`) open independent connections only when executed directly.
- **Actual Configured Pool & Timeout Values** (`backend/src/config/db.ts:63-73, 118-128` & `ecosystem.config.cjs:30-43`):
  - `maxPoolSize`: `Number(process.env.DB_MAX_POOL_SIZE || process.env.MONGO_MAX_POOL_SIZE) || 75` (`ecosystem.config.cjs` sets `75` in `env_production`, `50` in `env_staging`).
  - `minPoolSize`: `Number(process.env.DB_MIN_POOL_SIZE || process.env.MONGO_MIN_POOL_SIZE) || 15` (`ecosystem.config.cjs` sets `15` in `env_production`, `10` in `env_staging`).
  - `maxIdleTimeMS`: `30000` (30s, hardcoded in `db.ts:124`).
  - `serverSelectionTimeoutMS`: `15000` (15s, hardcoded in `db.ts:122`).
  - `waitQueueTimeoutMS`: `Number(process.env.DB_WAIT_QUEUE_TIMEOUT_MS) || 15000` (`ecosystem.config.cjs` sets `15000`).
  - `socketTimeoutMS`: `45000` (`db.ts:121`).
  - Other driver flags: `family: 4`, `retryWrites: true`, `retryReads: true`, plus `dns.setDefaultResultOrder('ipv4first')` (`db.ts:10-17`).
- **Cluster Connection Budget Risk:** `ecosystem.config.cjs:22` launches `4` PM2 cluster workers whenever `REDIS_URL` is present (`instances: process.env.PM2_INSTANCES ? Number(process.env.PM2_INSTANCES) : (process.env.REDIS_URL ? 4 : 1)`). With 4 workers and `DB_MAX_POOL_SIZE=75`, worst-case connection usage is **300 active connections** (and **60 persistent idle connections** via `minPoolSize=15`). If scaled to 8 workers without lowering `DB_MAX_POOL_SIZE`, it reaches **600 connections**, exceeding MongoDB Atlas M0's 500-connection ceiling.
- **Startup Race Condition:** `backend/src/server.ts:23-44` starts `server.listen(PORT)` *before* `connectDB()` resolves. Requests arriving during initial Atlas TLS/auth handshake face `503` on protected routes (`authMiddleware.ts:95-110`) or buffered/failed queries on public routes.
- **Reconnection, Monitoring & Shutdown:**
  - `db.ts:150-175` registers `error` and `disconnected` listeners once and retries every **5,000ms** (`scheduleReconnect()`) with no exponential backoff or jitter.
  - `db.ts:25-48` attaches a Mongoose slow-query plugin (`SLOW_QUERY_THRESHOLD_MS || 100` ms) for `^find|count|update|delete` (**misses `.aggregate()`**).
  - `db.ts:87-111` tracks CMAP `connectionCheckedOut`, `connectionCheckedIn`, and `connectionCheckOutFailed` metrics.
  - `server.ts:74` awaits `disconnectDB()` (`mongoose.disconnect()`) on `SIGTERM`/`SIGINT`/`uncaughtException`.
- **Hosting Evidence:** `backend/.env` sets `MONGO_URI` using a standard `mongodb://` seedlist pointing to a MongoDB Atlas cluster (`ATLAS_CLUSTER`), corroborated by `docs/BACKUP_RESTORE.md`. Network IP allowlists, Atlas tier (M0/M10/M20), and TLS/SCRAM settings live in Atlas Console and are **NOT VERIFIED** from the codebase.

### 2. Collection Index Audit (`backend/src/models/*.ts`)

| Domain | Model (`backend/src/models/...`) | Existing Indexes | Duplicate / Redundant Indexes | Missing Indexes & Query Inefficiencies |
|---|---|---|---|---|
| **Auth & OTP** | `User.ts` | `email` (`unique, sparse`), `googleId` (`sparse`), `studentId` (`sparse`), `teacherId` (`sparse`), `{ phone: 1 }` (`sparse`), `{ role: 1, createdAt: -1 }`, `{ enrolledCourses: 1 }`, `{ targetExam: 1, targetClass: 1 }`, text index `{ name, email, phone }` | None severe, though `{ targetExam, targetClass }` has no obvious hot query path. | `login` (`authController.ts:373-391`) queries `$or` across `email`, `phone`, `studentId` (2 variants) — all indexed, good. `getStaffList` (`role: { $ne: 'STUDENT' }`) scans non-student index entries. |
| **Auth & OTP** | `PhoneOtp.ts` | `phone` (`index`), TTL `{ expiresAt: 1 }` (`expireAfterSeconds: 0`), `{ phone: 1, purpose: 1 }` | **Duplicate prefix:** `{ phone: 1 }` is redundant with `{ phone: 1, purpose: 1 }`. | None. |
| **Courses** | `Course.ts` | `slug` (`unique`), `{ isPublished, status, category }`, `{ goal, targetClass, academicSession }`, `{ sortOrder, isPopular, createdAt }`, `{ status, createdAt }`, `{ targetClass, targetExam }`, text `{ title, description }` | `{ status: 1, createdAt: -1 }` overlaps partially with `{ isPublished, status, category }`. | `getAllCourses` filters `status: { $nin: ['draft', 'archived'] }, isPublished: { $ne: false }` and sorts by `{ createdAt: -1 }` — `$nin`/`$ne` are not selective on `{ status, createdAt }`. `updateCourse`/`deleteCourse`/`seoRenderer` query `{ id }` and case-insensitive regex on `title` without indexes. |
| **Free Lectures** | `FreeLecture.ts` | `id` (`unique, index`), `trackId` (`index`), `{ status, subject }`, `{ trackId, order }`, `{ isFree, status, subject, trackId }`, text `{ title, description, dppName }` | **Duplicate:** `id` has both `unique: true` & `index: true`; `trackId` (`index: true`) is redundant with `{ trackId: 1, order: 1 }`. | `getFreeLectures` filters `{ status: { $nin: [...] } }` and sorts `{ trackId: 1, order: 1 }`. |
| **Orders & Payments** | `Order.ts` | `orderId` (`unique, index`), `paymentId` (`index`), `courseId` (`index`), `status` (`index`), `{ userId: 1, createdAt: -1 }`, `{ status: 1, createdAt: -1 }`, `{ studentEmail: 1, createdAt: -1 }` | **Duplicate:** `orderId` has both `unique: true` & `index: true`; `status` (`index: true`) is redundant with `{ status: 1, createdAt: -1 }`. | **Missing `{ createdAt: -1 }`:** `analyticsController.ts:64-90` queries `Order.find({ createdAt: { $gte, $lte } })` when `status='ALL'` -> **COLLSCAN**. **Missing `{ userId: 1, courseId: 1, status: 1 }`:** `paymentController.ts:871` checks `Order.countDocuments({ userId, courseId, status: 'SUCCESS' })` on refunds. |
| **Coupons & Webhooks** | `Coupon.ts`, `CouponRedemption.ts`, `WebhookEvent.ts` | `Coupon`: `code` (`unique, index`), `isActive` (`index`), `{ code, isActive }`. `CouponRedemption`: `couponId`, `couponCode`, `orderId` (`unique, index`), `status`, partial unique `{ couponCode, userId }`, `{ couponCode, studentEmail }`. `WebhookEvent`: `eventId` (`unique, index`), `eventType`, TTL `{ createdAt: 1 }` (90d). | **Duplicates:** `Coupon.code` (`unique` + `index` + `{ code, isActive }`); `CouponRedemption.orderId` (`unique` + `index`) & `couponCode` (`index` + compound prefixes); `WebhookEvent.eventId` (`unique` + `index`). | None functional. |
| **Test Series** | `TestSeries.ts` | `id` (`unique`), `slug` (`unique`), `order` (`index`), `{ order, createdAt }`, `{ status, examType }`, `{ status, createdAt }`, `{ status, 'schedule.startWindow' }`, `{ examType, format, status, createdAt }` | **Duplicate:** `order` (`index: true`) is redundant with `{ order: 1, createdAt: -1 }`. | `getAllTestSeries` (`testSeriesController.ts:1060-1152`) builds `$or` blocks with unanchored case-insensitive `$regex` across `title`, `subtitle`, `badgeCode`, `targetClass` (forcing collection scans for class/category tabs). |
| **Test Submissions** | `TestSubmission.ts` | `submissionId` (`unique, index`), `testId` (`index`), `studentId` (`index`), `submittedAt` (`index`), `status` (`index`), `solutionSchedule.solutionUnlockAt` (`index`), `{ testId, studentId, status }`, `{ testId, status, score: -1, timeSpentSeconds: 1 }`, `{ studentId, createdAt: -1 }` | **Duplicates:** `submissionId` (`unique` + `index`); `testId` (`index` + 2 compound prefixes); `studentId` (`index` + `{ studentId, createdAt }`). | **Missing `{ studentId: 1, submittedAt: -1 }`** and **`{ studentEmail: 1, submittedAt: -1 }`**: `getMyTestSubmissions` (`testSeriesController.ts:3300`) sorts by `{ submittedAt: -1, updatedAt: -1 }`; `getTestSeriesByIdOrSlug` (`1551`) queries `studentEmail` with case-insensitive regex! Also **missing `{ status: 1, updatedAt: 1 }`** for `reconcileFinances.ts` orphan cleanup, and no TTL exists on `IN_PROGRESS` drafts. |
| **DPP & PYQ** | `DppPyq.ts`, `QuestionBank.ts`, `PdfImportHistory.ts` | `DppPyq`: `id` (`unique, index`), `slug` (`unique, index`), `status`, `order`, `{ order, createdAt }`, `{ moduleType, order, createdAt }`, `{ status, subject }`, `{ status, createdAt }`, `{ moduleType, subject, status, createdAt }`, `{ chapter, subject }`, text index. `QuestionBank`: `id` (`unique, index`), `exam`, `year`, `chapter`, `{ exam, subject, year }`, text index. `PdfImportHistory`: `id` (`unique, index`), `status`, `{ createdAt: -1 }`, TTL `{ createdAt: 1 }` (90d). | **Duplicates:** `DppPyq.id` & `slug` (`unique` + `index`), `order` (`index` + `{ order, createdAt }`), `status` (`index` + `{ status, ... }`); `QuestionBank.id` (`unique` + `index`), `exam` (`index` + `{ exam, subject, year }`); `PdfImportHistory.id` (`unique` + `index`). | `dppPyqController.ts:291-308` runs `$regex` on `moduleType`, `subject`, and `targetClass` — defeating `{ moduleType, subject, status, createdAt }` compound index and lacking an index on `targetClass`. |
| **Doubts & Reviews** | `Doubt.ts`, `Review.ts` | `Doubt`: `courseId`, `subject`, `status`, `{ courseId, status, createdAt }`, `{ studentEmail, createdAt }`, `{ status, subject, createdAt }`. `Review`: `courseId`, `status`, `{ courseId, status, createdAt }`, `{ status, rating }`, `{ studentEmail }`. | **Duplicates:** `Doubt.courseId` & `status`; `Review.courseId` & `status` (all redundant prefixes). | **Missing `Doubt { studentId: 1, createdAt: -1 }`** (hot path in `getDoubts`). **Missing `Review { status: 1, createdAt: -1 }`** (public `getAllReviews` filters `status: 'APPROVED'` and sorts `{ createdAt: -1 }` without `rating`!). |
| **Video, Watch & Live** | `Video.ts`, `WatchProgress.ts`, `PlaybackSession.ts`, `LiveSession.ts` | `Video`: `courseId`, `status`, `{ courseId, lectureId }`, `{ courseId, status }`. `WatchProgress`: `studentId`, `courseId`, `lectureId`, `isCompleted`, unique `{ studentId, courseId, lectureId }`. `PlaybackSession`: `studentId`, `sessionId` (`unique, index`), `isActive`, `revoked`, `{ studentId, isActive, revoked }`, TTL `{ lastHeartbeat: 1 }` (24h). `LiveSession`: `roomId` (`unique, index`), `batchId`, `courseId`, `courseSlug`, `lectureId`, `status`, `{ status, startedAt }`, `{ batchId, status }`. | **Duplicates:** `Video.courseId`; `WatchProgress.studentId`; `PlaybackSession.sessionId` & `studentId`; `LiveSession.roomId`, `batchId`, `status`. | `getVideos` (`lmsVideoController.ts:741`) sorts `{ createdAt: -1 }` without `{ courseId: 1, createdAt: -1 }`. |
| **CMS, Leads, Offers, Locks** | `CMS.ts`, `Lead.ts`, `Offer.ts`, `DistributedLock.ts` | `CMS`: `key` (`unique`). `Lead`: `leadId` (`unique`), `{ status, createdAt }`, `{ assignedCounselor, status }`, `mobile`, `email`, text index. `Offer`: `offerType`, `isActive`, `{ offerType, isActive }`. `DistributedLock`: `lockKey` (`unique, index`), TTL `{ expiresAt: 1 }` (3600s). | **Duplicates:** `Offer.offerType` (`index` + `{ offerType, isActive }`); `DistributedLock.lockKey` (`unique` + `index`). | `getAllLeads` (`leadController.ts:131,145`) sorts `{ createdAt: -1 }` without `{ createdAt: -1 }` index and counts `{ priority: 'High' }` without a `priority` index. `getAllOffers` sorts `{ priority: 1, updatedAt: -1, createdAt: -1 }` (collection is tiny, low impact). |
| **Notifications** | *(None)* | No `Notification` schema/collection exists in `backend/src/models/`. | N/A | Notifications are ephemeral Socket.IO events (`notification:new`), not persisted or indexed in MongoDB. |

---

## D. Redis Detailed Findings

### 1. Client Lifecycle & Configuration (`backend/src/config/redis.ts` & `backend/src/server.ts`)
- **Integration Status:** `ioredis@^6.0.0` and `@socket.io/redis-adapter@^8.3.0` are installed (`backend/package.json:24,45`). `backend/.env` has `REDIS_URL` set to a non-empty URL (`CONFIGURED_URL`).
- **Initialization:** `server.ts:32` invokes `initRedis()` asynchronously after `server.listen()`.
- **Connection Options (`redis.ts:7-17`):**
  - `connectTimeout: 10000`, `maxRetriesPerRequest: 3`, `enableReadyCheck: true`, `lazyConnect: true`.
  - `retryStrategy(times)`: `Math.min(times * 100, 3000)` (caps at 3s).
- **Client Count per Worker Process:**
  - **1 singleton cache client** (`redisClient` in `redis.ts:4`) shared across all HTTP controllers.
  - **2 Socket.IO adapter clients** (`pubClient` + `subClient` via `createRedisClient()` and `pubClient.duplicate()` in `sockets/socket.ts:195-196`) when `REDIS_URL` is set.
  - Total: **3 Redis connections per PM2 worker** (12 Redis connections across 4 default workers).
- **Graceful Shutdown & Resilience:**
  - `disconnectRedis()` (`redis.ts:88-100`) calls `redisClient.quit()` (with `.disconnect()` fallback). **Note:** `pubClient` and `subClient` created in `socket.ts` are **not** explicitly closed inside `disconnectRedis()`, though `io.close()` tears down socket server resources.
  - `cacheGet`, `cacheSet`, `cacheDel`, `cacheDelPattern` (`redis.ts:105-171`) all guard on `isRedisReady()` and swallow/warn on errors, returning `null`/`false`/`0` so the app falls back to MongoDB or in-memory Maps (`signupOtpMemoryStore`, `usedRefreshJtis`, `usedFirebaseRecoveryTokens`) if Redis is down.

### 2. Actual Redis Usage vs. Missed Opportunities

| Use Case | Implemented in Code? | Location & TTL / Behavior |
|---|---|---|
| **CMS Config Caching** | Yes (`cms:${type}`) | `cmsController.ts:50-67,87,106` — TTL `600s` (10m); invalidated on `saveCMSConfig` / `resetCMSConfig`. |
| **Course Catalog & Detail Caching** | Yes (`courses:all`, `course:${slug}`) | `courseController.ts:179,352,364,498,590,...` — TTL `60s`; invalidated across `courseController`, `freeLectureController`, `liveController`. *(Note: `cacheDelPattern` is imported at `courseController.ts:12` but unused; paginated `/courses?limit=...` bypasses Redis completely.)* |
| **Refresh Token Replay Protection** | Yes (`auth:refresh:used:${jti}`) | `authController.ts:39,49` — TTL `7d` (`7 * 24 * 60 * 60`), paired with per-worker `usedRefreshJtis` `Set`. |
| **Signup Email OTP & Firebase Replay** | Yes (`signup_otp:${email}`, `fb_recovery_used:${digest}`) | `authController.ts:1967-2033, 2113-2183` — TTL `300s` (OTP) and `900s` (Firebase), paired with in-memory `Map` fallback. |
| **Dynamic Sitemap XML Caching** | Yes (`seo:sitemap:xml`) | `seoRenderer.ts:303-372` — TTL `600s`. *(Not invalidated when courses are created/updated/deleted.)* |
| **Socket.IO Cluster Pub/Sub** | Yes (`@socket.io/redis-adapter`) | `sockets/socket.ts:193-218` — connects asynchronously after `initSocket()` returns. |
| **API Rate Limiting** | **No** | `express-rate-limit` uses default in-memory `MemoryStore` everywhere (`securityMiddleware.ts`, `authRoutes.ts`, `leadRoutes.ts`, `lmsVideoRoutes.ts`, `uploadRoutes.ts`). |
| **Executive Analytics / Offers / DPP-PYQ / TestSeries** | **No** | `analyticsController.ts` (20s), `offerController.ts` (3s), `dppPyqController.ts` (30s) use **per-worker in-memory variables**; `testSeriesController.ts:985` has an empty `invalidateTestSeriesCache = () => {}`. |
| **Auth User / `tokenVersion` & HLS Session Checks** | **No** | `authMiddleware.ts:127` and `lmsVideoController.ts:422,488,552` query MongoDB on every single request / `.ts` video segment. |
| **Live Classroom Room State** | **No** | `sockets/socket.ts:49` stores `liveRoomsState` (`allowChat`, `chatDelaySeconds`, `bannedUsers`, `activePoll`, `participants`) in process memory. |
| **Distributed Locks & Background Job Queues** | **No** | `distributedLock.ts` uses MongoDB `DistributedLock`; `videoTranscodeService.ts` uses an in-memory array queue. |

---

## E. Critical Issues (Bugs, Bottlenecks, Security & Infrastructure Risks)

### 1. [SECURITY - P0] Express 5 `req.query` NoSQL Injection Sanitizer Bypass
- **Location:** `backend/src/middlewares/securityMiddleware.ts:108-119` vs. `backend/node_modules/express/lib/request.js:230-241`.
- **Evidence:** Express 5 defines `req.query` as a read-only getter that re-parses the raw query string on every property access (`return queryparse(querystring)`). `securityMiddleware.ts:112-114` calls `sanitizeObject(req.query)` on the temporary object returned by the getter without re-binding `req.query` via `Object.defineProperty(req, 'query', ...)` (unlike `validateMiddleware.ts:75`, which explicitly does).
- **Impact:** Every controller reading `req.query` without a strict Zod query schema receives an **unsanitized object** containing `$`-operators or dotted keys. Public `GET /api/v1/test-series` (`testSeriesController.ts:1153,1157,1160`) passes `examType`, `format`, and `status` directly into MongoDB `filter`; admin endpoints `GET /api/v1/analytics` (`analyticsController.ts:67-68`), `GET /api/v1/payment/orders` (`paymentController.ts:924,927`), and `GET /api/v1/lms/videos` (`lmsVideoController.ts:739`) do the same.

### 2. [SCALABILITY - P0] Split-Brain Socket.IO Live Classroom State Across PM2 Cluster Workers
- **Location:** `ecosystem.config.cjs:22` and `backend/src/sockets/socket.ts:49, 193-218`.
- **Evidence:** When `REDIS_URL` is configured, `ecosystem.config.cjs` launches **4 PM2 cluster workers**. While `@socket.io/redis-adapter` relays emitted events between workers, `liveRoomsState` (`Map<string, LiveRoomModerationState>`)—which holds `participants`, `activePoll` (questions, options, `voters` Map), `allowChat`, `chatDelaySeconds`, and `lastSentAtByUser`—lives in each worker's local RAM.
- **Impact:** Students connected to Worker 2 cannot see or vote on an `activePoll` stored on Worker 1, viewer counts/rosters diverge per worker, and slow-mode / ban updates via socket handlers only mutate local worker state until refreshed from MongoDB. Additionally, `io.adapter(...)` is attached inside an async `.then()` (`socket.ts:206-210`) after `initSocket()` returns, creating a startup race window.

### 3. [SECURITY / RELIABILITY - P0] In-Memory Rate Limiting in Clustered Deployment & Webhook Rate Limiting
- **Location:** `backend/src/middlewares/securityMiddleware.ts:9-78`, `authRoutes.ts:37-73`, `leadRoutes.ts:11-17`, `lmsVideoRoutes.ts:10-28`, `uploadRoutes.ts:13-19`, `app.ts:267`.
- **Evidence:** All `rateLimit(...)` instances omit `store`, defaulting to in-memory `MemoryStore`. Also `app.ts:267` applies `globalApiLimiter` to `/api/v1/payment/webhook`.
- **Impact:** Under 4 PM2 workers, effective per-IP limits multiply by 4× (e.g., 200 uploads or 120 auth attempts instead of 50 / 30) and reset on every worker restart. Conversely, burst Razorpay webhooks from a shared gateway IP share `globalApiLimiter`.

### 4. [PERFORMANCE - P0] Synchronous Disk I/O, Unbounded Memory Buffering & Per-Segment DB Queries in Video/File Pipelines
- **Location:** `backend/src/controllers/lmsVideoController.ts:166-205, 422-569`, `backend/src/controllers/uploadController.ts:32-45, 330-335`, `backend/src/utils/fileValidation.ts:7-18, 132-136`.
- **Evidence:**
  - `uploadChunk` (`lmsVideoController.ts:195-204`) reads every 50MB chunk synchronously via `fs.readFileSync` and writes in a tight loop without awaiting `drain` backpressure, while `uploadChunk` also skips `uploadMetadataSchema` Zod validation (`lmsVideoController.ts:151-153`).
  - `streamMasterPlaylist`, `streamVariantPlaylist`, and `streamSegment` execute `await PlaybackSession.findOne({ sessionId })` (a MongoDB round-trip) **plus** synchronous `fs.existsSync` / `fs.readFileSync` on **every `.m3u8` and `.ts` segment request**.
  - `uploadPdfMiddleware.array('files', 15)` (`dppPyqRoutes.ts:77`, `uploadMiddleware.ts:3-8`) uses `multer.memoryStorage()` with a 50MB/file limit—allowing up to **750MB** of raw buffers in Node heap concurrently (PM2 restarts at `1024M`).
  - `scanFileForMaliciousContent` (`fileValidation.ts:134`) reads up to 100MB into memory synchronously via `fs.readFileSync`.

### 5. [RELIABILITY / SECURITY - P0] Runtime `.env` File Mutation & Non-Transactional Payment Fulfillment
- **Location:** `backend/src/controllers/aiFormatController.ts:82-127`, `backend/src/controllers/paymentController.ts:552-635`.
- **Evidence:**
  - `updateGeminiConfig` (`POST /api/v1/system/gemini-config`) mutates `backend/.env` on disk (`fs.writeFileSync`) and `process.env.GEMINI_API_KEY` in only the handling worker's memory—causing config drift across PM2 cluster workers and risking `.env` corruption under concurrent writes.
  - `verifyPayment` updates `Order`, `CouponRedemption`, `User.enrolledCourses`, and `Course.enrolmentCount` across separate non-transactional writes (`paymentController.ts:553-634`); a mid-flight failure leaves `Order` as `SUCCESS` without incrementing `Course.enrolmentCount` or enrolling the `User`.

### 6. [PERFORMANCE / ARCHITECTURE - P1] Unpaginated Heavy Payloads, Full-Collection Aggregations & Uncached SSR Meta
- **Location:** `courseController.ts:264-273`, `testSeriesController.ts:1207`, `dppPyqController.ts:371`, `freeLectureController.ts:607`, `paymentController.ts:939-958`, `analyticsController.ts:90-100`, `app.ts:393` + `seoRenderer.ts:163-193`.
- **Evidence:**
  - Default `GET /courses`, `GET /test-series`, `GET /dpp-pyq`, `GET /free-lectures`, and `GET /auth/students` (when `limit` is omitted) return entire collections without `.limit()`, including full embedded `questions[]` and `curriculumSections[]`.
  - `getOrdersList` runs an unfiltered `Order.aggregate([{ $group: ... }])` over the entire `Order` collection on every paginated admin page request.
  - `getDashboardAnalytics` pulls all matching `Order` documents into Node memory and iterates/filters in JS instead of aggregating in MongoDB.
  - `app.ts:393` executes `resolveRouteMeta(req.path)` -> MongoDB `CMSConfig`/`Course` lookup on every SPA HTML navigation without Redis caching.

### 7. [AVAILABILITY / SCALABILITY - P1] Non-Durable Video Transcoding Queue & `bcrypt` Threadpool Saturation
- **Location:** `backend/src/services/videoTranscodeService.ts:15-61`, `backend/src/models/User.ts:254-265`.
- **Evidence:**
  - `VideoTranscodeService` stores pending jobs in an in-memory `queue: TranscodeJob[]`. Worker restart or `max_memory_restart` drops queued/active jobs, leaving `Video` documents permanently stuck in `uploading`/`processing`. Running 3-resolution FFmpeg transcodes inside API workers on a VPS will starve Express event loops/CPU.
  - `User` hashes passwords with `bcrypt.genSalt(12)` (`User.ts:254`), consuming ~250–400ms of libuv worker thread CPU per login/registration on a 4-thread pool.

### 8. [OBSERVABILITY / SECURITY - P1] Missing Redis Health Telemetry, Request Timeout `ERR_HTTP_HEADERS_SENT`, and `console.*` Secret Leakage Risk
- **Location:** `apiRoutes.ts:49-144`, `timeoutMiddleware.ts:28-47`, `db.ts`, `redis.ts`, `courseController.ts`, `testSeriesController.ts`, `socket.ts`.
- **Evidence:**
  - `/health/readiness` and `/health/metrics` report MongoDB state and Node memory, but omit **Redis readiness/latency**, **error monitoring (Sentry)**, **CPU/event-loop lag**, and **`.aggregate()` slow queries**.
  - `timeoutMiddleware.ts:41` sends HTTP `408` while the async controller continues running; when the controller later calls `res.json(...)`, Node can emit `ERR_HTTP_HEADERS_SENT`.
  - Multiple files still call `console.log`/`console.error`/`console.warn` instead of Pino `logger` (`backend/src/config/logger.ts`), bypassing structured JSON formatting and field redaction.

---

## F. Production Scalability Evaluation (100 / 500 / 1,000 / 5,000 Concurrent Users)

> **Verification Disclaimer:** Load test scripts exist in the repository (`scripts/load-tests/k6-dk-academy.js` and `scripts/load-tests/run-local-benchmark.mjs`), but **no production or staging load test was executed during this read-only audit** (and `run-local-benchmark.mjs` only hits `/api/v1/health` and `/api/v1/health/liveness`). All concurrency evaluations below are **architectural bottleneck analyses**, not verified benchmark results.

| Concurrency Tier | Estimated Behavior & First Components to Degrade | Primary Root Causes in Codebase |
|---|---|---|
| **100 Concurrent Users** | **Likely manageable on a single Hostinger VPS (4 vCPU / 4–8 GB RAM) with Redis active**, provided no bulk PDF/video uploads or FFmpeg transcodes run concurrently. | - `GET /courses` and `GET /test-series` return large unprojected JSON payloads (mitigated partially by gzip `compression` and `courses:all` 60s Redis cache).<br>- `protect` runs `User.findById` per request.<br>- Live classroom `liveRoomsState` already breaks if PM2 cluster > 1 worker. |
| **500 Concurrent Users** | **Noticeable tail latency spikes (P95/P99 > 1–3s) during exam starts or live video classes.** | - **First bottleneck — Node.js CPU & Threadpool:** Concurrent logins (`bcrypt` cost 12 on 4 libuv threads) + uncached `GET /test-series` (full `questions[]` + Node.js sort + 2 `CMSConfig` queries) + `protect` `User.findById`.<br>- **Second bottleneck — HLS Streaming & Disk I/O:** ~500 viewers × 1 segment/6s ≈ 83 req/s each running `PlaybackSession.findOne` + sync `fs.existsSync` + Node disk streaming.<br>- **Cluster inconsistency:** 4 PM2 workers cause 4× `MemoryStore` rate-limit drift and split-brain Socket.IO polls/rosters. |
| **1,000 Concurrent Users** | **High risk of 502/408 timeouts, video buffering, and PM2 worker restarts (`1024M`).** | - **First bottleneck — Hostinger VPS Network & Disk I/O:** 1,000 concurrent 720p HLS viewers (~1.5 Mbps each) require ~**1.5 Gbps** sustained egress, saturating single-VPS bandwidth and local disk read throughput.<br>- **Second bottleneck — MongoDB Atlas:** 4 workers × `maxPoolSize: 75` = 300 connections; unindexed `Order` date queries, `TestSubmission` email/sort scans, and 166+ `PlaybackSession` reads/sec + `autosave` upserts saturate M0/M10 IOPS.<br>- **Third bottleneck — Event Loop:** Sync `fs` operations, large JSON serialization (`express.json` 15MB, `TestSeries` full papers), and `io.emit` global broadcasts block event loops. |
| **5,000 Concurrent Users** | **Guaranteed failure on single Hostinger VPS + current architecture.** | - **Hostinger VPS / Single-Node Limits:** Cannot sustain ~5–7.5 Gbps video egress, 5,000+ persistent WebSocket connections + HTTP keep-alive sockets on a single host, or Apache/LiteSpeed reverse proxy file-descriptor limits.<br>- **MongoDB:** 300–600 connections + 5,000×10s exam autosaves (500 writes/sec) + per-request `User.findById` + per-segment `PlaybackSession` lookups will exhaust Atlas M0/M10/M20 connections and CPU.<br>- **Express/Node:** In-memory rate limits, in-memory `analytics`/`offers`/`dppPyq` caches, and unqueued FFmpeg/PDF memory spikes cause OOM crashes. Requires horizontal multi-instance nodes behind a load balancer, CDN/object-storage offloading (S3/R2 + Cloudflare/CloudFront) for HLS & PDFs, Redis-backed rate limits/sessions/socket state, and MongoDB Atlas M20/M30+ with fixed indexes. |

---

## G. Security & Monitoring Assessment

### Security Checklist Summary
- **Authentication & JWT (`authMiddleware.ts`, `jwt.ts`):** Strong `HS256`, `issuer`, `audience`, `purpose` claim separation, HMAC-derived refresh & HLS signing keys, `tokenVersion` + `passwordChangedAt` revocation, account lockout after 5 failures (`15m`), and `denyByDefaultApiGate`. **Gap:** `protect` hits MongoDB every request; `authRoutes` does not verify email/phone ownership beyond OTP flows; `createStaffByAdmin` returns `initialPassword` in JSON response.
- **Authorization / RBAC (`authMiddleware.ts`, controllers):** `authorize(...roles)` + object-level ownership checks on `Order`, `Doubt`, `TestSubmission`, `PlaybackSession`, `Course`, and `LiveSession`.
- **Input Validation & NoSQL Injection:** Zod schemas protect many POST/PUT/PATCH routes (`authRoutes`, `paymentRoutes`, `leadRoutes`, `liveRoutes`, `doubtRoutes`, `reviewRoutes`, `couponRoutes`). **Critical Bug:** `sanitizeInputs` in `securityMiddleware.ts` fails to sanitize `req.query` in Express 5, leaving unvalidated `GET` routes vulnerable to `$`-operator injection.
- **CORS & Helmet (`app.ts:70-262`, `socket.ts:157-186`):** Explicit CORS allowlist (rejects `*` credentialed origin; HTTPS-only for `dkacademyjee.com` in production), HSTS preload, CSP (`objectSrc: 'none'`, `frameAncestors: 'none'`). **Note:** `scriptSrc`/`styleSrc` include `'unsafe-inline'`, and `.htaccess` disables `mod_security` (`SecFilterEngine Off`) and LiteSpeed bot captcha (`verifycaptcha:off`).
- **Payment Webhook Verification (`paymentController.ts:673-913`):** Raw body mounted before `express.json()`, HMAC-SHA256 verified via `crypto.timingSafeEqual`, `WebhookEvent` DB idempotency + bounded in-memory Set, amount/currency validation, atomic `Order` status transitions.
- **File Uploads (`uploadRoutes.ts`, `uploadMiddleware.ts`, `videoUploadMiddleware.ts`, `fileValidation.ts`):** Extension + MIME whitelist, magic-byte validation, active-content/macro scan, randomized UUID filenames, SSRF allowlist + manual redirect hop validation on `/upload/view-pdf`. **Gap:** `uploadChunk` lacks Zod metadata validation, and `uploadController.ts` / `fileValidation.ts` perform blocking sync file reads.
- **Logging & Network Restrictions:** Pino `redact` (`logger.ts`) covers secrets, tokens, passwords, and URIs, but `console.*` calls bypass it. MongoDB Atlas IP allowlists and Redis AUTH/TLS/network firewall rules are **NEEDS INVESTIGATION** (external infra).

### Monitoring & Health Checks Matrix

| Capability | Status | Details |
|---|---|---|
| API Health & Liveness | **ACTIVE / IMPLEMENTED** | `GET /api/v1/health`, `GET /api/v1/health/liveness` (`apiRoutes.ts:32-47`). |
| MongoDB Readiness & Pool Metrics | **IMPLEMENTED BUT NOT VERIFIED** | `GET /api/v1/health/readiness` checks `readyState === 1`; `/health/metrics` exposes CMAP pool counters (`apiRoutes.ts:50-144`). |
| Redis Health & Metrics | **NOT IMPLEMENTED** | Neither `/health/readiness` nor `/health/metrics` checks `isRedisReady()` or Redis latency/memory. |
| Slow Query Logging | **PARTIALLY IMPLEMENTED** | Logs `find`/`count`/`update`/`delete` `>100ms` (`db.ts:25-48`); **missing `.aggregate()` hooks**. |
| API Response-Time & Error Monitoring | **PARTIALLY IMPLEMENTED** | Per-request `durationMs` logged via Pino (`loggerMiddleware.ts`); **missing** p50/p95/p99 aggregation, Prometheus `/metrics`, and Sentry SDK (CSP allows `*.sentry.io`, but `@sentry/node` is not installed). |
| Memory & CPU / Event-Loop Monitoring | **PARTIALLY IMPLEMENTED** | `process.memoryUsage()` and `os.freemem()`/`totalmem()` exposed in `/health/metrics`; **missing** `process.cpuUsage()` and `monitorEventLoopDelay()`. |
| Structured Logging | **PARTIALLY IMPLEMENTED** | `pino` configured (`logger.ts`), but dozens of `console.log`/`warn`/`error` calls remain in `db.ts`, `redis.ts`, `courseController.ts`, `testSeriesController.ts`, `socket.ts`, `uploadController.ts`. |

---

## H. Recommended Improvements (Prioritized)

### P0 — Critical Security & Production Reliability
1. **Fix Express 5 `req.query` NoSQL Sanitizer Bypass (`securityMiddleware.ts`):** Shadow `req.query` via `Object.defineProperty(req, 'query', { value: sanitizedQuery, writable: true, configurable: true, enumerable: true })` (matching `validateMiddleware.ts:75`), and coerce query params with `String(...)` in `testSeriesController`, `analyticsController`, `paymentController`, and `lmsVideoController`.
2. **Migrate Socket.IO `liveRoomsState` to Redis (`sockets/socket.ts`):** Move room moderation flags, banned users, slow-mode timestamps, active polls/votes, and participant rosters from process `Map` to Redis (`HSET`/`SADD`/`EXPIRE`) so PM2 cluster workers share consistent live classroom state. Await Redis adapter connection before opening socket listeners or enforce sticky sessions at Nginx/LiteSpeed.
3. **Back `express-rate-limit` with Redis (`rate-limit-redis`):** Attach a Redis store to `globalApiLimiter`, `authLimiter`, `otpLimiter`, `otpIdentifierLimiter`, `paymentActionLimiter`, `aiActionLimiter`, `uploadRateLimiter`, and `lmsVideoRoutes` limiters. Exempt `/api/v1/payment/webhook` from `globalApiLimiter` (rely on Razorpay HMAC + `WebhookEvent` idempotency).
4. **Remove Runtime `.env` Mutation (`aiFormatController.ts`):** Store dynamic Gemini config in MongoDB (`CMSConfig` or a dedicated settings document cached in Redis with pub/sub or short TTL) instead of writing `backend/.env` on disk.
5. **Expose Redis Health in `/health/readiness` & `/health/metrics` (`apiRoutes.ts`):** Report `redis: isRedisReady() ? 'connected' : 'disconnected'` and `PING` latency so load balancers and operators have visibility into cache/pub-sub health.

### P1 — High-Priority Performance & Scalability
1. **Eliminate Synchronous File I/O & Optimize HLS Delivery (`lmsVideoController.ts`, `uploadController.ts`, `fileValidation.ts`):**
   - Replace `fs.existsSync`/`fs.readFileSync`/`fs.unlinkSync` with `fs.promises.*` and streaming pipelines (`pipeline(fs.createReadStream(...), writeStream)`).
   - Cache active `PlaybackSession` records in Redis (`hls:session:<sessionId>`, short TTL) so `.ts` video segments do not hit MongoDB 83–800 times/sec.
   - Offload HLS video storage & delivery from Node.js/Hostinger VPS disk to S3/Cloudflare R2 + CDN with signed URLs/cookies.
2. **Clean Up Duplicate Indexes & Add Missing Compound Indexes:**
   - Remove redundant `index: true` on `unique: true` fields and redundant single-field indexes across all 18 affected models.
   - Add `Order { createdAt: -1 }` and `{ userId: 1, courseId: 1, status: 1 }`; `TestSubmission { studentId: 1, submittedAt: -1 }`, `{ studentEmail: 1, submittedAt: -1 }`, and `{ status: 1, updatedAt: 1 }` (or TTL on abandoned `IN_PROGRESS` drafts); `Review { status: 1, createdAt: -1 }`; `Doubt { studentId: 1, createdAt: -1 }`; `Lead { createdAt: -1 }`, `{ priority: 1 }`.
3. **Enforce Default Pagination & Projections on Catalog Endpoints (`courseController`, `testSeriesController`, `dppPyqController`, `freeLectureController`):**
   - Default `limit` (e.g., `20`–`50`) and exclude heavy `questions[]` / `curriculumSections[].lectures[].mcqs` on list views; compute `getOrdersList` and `getDashboardAnalytics` summaries using MongoDB `$match` + `$group` pipelines rather than loading raw orders into Node memory.
4. **Move In-Memory Caches & Queues to Redis / BullMQ:**
   - Move `analyticsController`, `offerController`, `dppPyqController`, `seoRenderer.resolveRouteMeta`, and `testSeriesController` caches to Redis.
   - Cache `User` auth/revocation metadata (`tokenVersion`, `isSuspended`, `role`, `enrolledCourses`) in Redis with short TTL (30–60s) and invalidate on logout/password change/enrollment.
   - Move `videoTranscodeService` FFmpeg jobs to a durable BullMQ + Redis worker process separated from API HTTP workers.
5. **Wrap `verifyPayment` Fulfillment in a MongoDB Transaction:** Use `mongoose.startSession()` + `session.withTransaction()` for `Order` status transition, `CouponRedemption`, `User` enrollment, and `Course.enrolmentCount` increment (requires MongoDB Atlas replica set, which Atlas provides).

### P2 — Medium-Priority Optimizations
1. **Add `.aggregate()` Slow-Query Hooks & Event-Loop Lag Monitoring:** Instrument `schema.pre/post('aggregate')` in `db.ts` and `monitorEventLoopDelay()` in `/health/metrics`.
2. **Replace `console.*` with Pino `logger`:** Ensure all logs flow through `backend/src/config/logger.ts` so PII/secret redaction and JSON log shipping work uniformly.
3. **Use `AbortController` in `timeoutMiddleware.ts`:** Propagate an `AbortSignal` / timeout flag so timed-out handlers stop executing and never trigger `ERR_HTTP_HEADERS_SENT`.
4. **Prevent Memory Exhaustion on Bulk PDF/DOCX Uploads:** Switch `uploadPdfMiddleware` (`dppPyqRoutes.ts:77`) from `multer.memoryStorage()` (up to 15 × 50MB in RAM) to disk temp storage or lower max concurrent files/size, and validate `uploadChunk` metadata with `uploadMetadataSchema`.
5. **Normalize Case-Insensitive Filters & `bcrypt` Cost:** Store normalized lowercase fields (`moduleType`, `subject`) or use exact matches instead of `$regex` in `dppPyqController`/`testSeriesController`, and benchmark `bcrypt` cost 10 vs 12 (or Argon2id) under expected login bursts.

### P3 — Future Improvements
1. **Dedicated APM & Error Tracking:** Install and initialize `@sentry/node` (matching existing CSP allowlist) and export Prometheus metrics (`/metrics`).
2. **Persisted Notification Collection:** Create a `Notification` model with TTL & `{ userId: 1, read: 1, createdAt: -1 }` index so notifications survive offline disconnects.
3. **Run Verified k6 Load Tests in Staging:** Execute `scripts/load-tests/k6-dk-academy.js` (`normal`, `peak`, `spike`, `sustained`, `ramp` profiles) against a staging Atlas + Redis environment and record actual P95/P99 and error baselines.

---

## I. Implementation Roadmap (Phased Plan — Not Executed)

1. **Phase 1 — Immediate Security & Correctness Fixes (Days 1–2):**
   - Fix Express 5 `req.query` shadowing in `securityMiddleware.ts` + add strict query coercion/Zod validation on public `GET` routes.
   - Remove runtime `.env` writes in `aiFormatController.ts`.
   - Add `uploadMetadataSchema` validation to `uploadChunk`.
   - Replace `console.*` with Pino `logger`.
2. **Phase 2 — Redis & Cluster State Unification (Days 3–5):**
   - Wire `rate-limit-redis` into all HTTP rate limiters; remove `globalApiLimiter` from `/payment/webhook`.
   - Migrate `sockets/socket.ts` `liveRoomsState` (moderation, polls, roster) to Redis and await adapter readiness before accepting connections.
   - Add Redis readiness & latency to `/health/readiness` and `/health/metrics`.
   - Migrate `analyticsController`, `offerController`, `dppPyqController`, `testSeriesController`, and `seoRenderer.resolveRouteMeta` caches to Redis.
3. **Phase 3 — MongoDB Index & Query Optimization (Days 6–8):**
   - Audit and remove duplicate indexes across all 18 models; add missing compound indexes (`Order`, `TestSubmission`, `Review`, `Doubt`, `Lead`).
   - Add `.aggregate()` slow-query logging to `db.ts`.
   - Enforce pagination & field projections on `GET /courses`, `GET /test-series`, `GET /dpp-pyq`, `GET /free-lectures`, and `GET /auth/students`; refactor `getDashboardAnalytics` and `getOrdersList` aggregations.
   - Wrap `verifyPayment` in a MongoDB replica-set transaction.
4. **Phase 4 — Media Pipeline, Background Jobs & Load Verification (Days 9–14):**
   - Convert `lmsVideoController` & `fileValidation` sync `fs` calls to async streams; cache `PlaybackSession` in Redis; plan migration of HLS video & PDFs to object storage + CDN.
   - Move `videoTranscodeService` to BullMQ + Redis worker.
   - Run `k6-dk-academy.js` (`normal` -> `peak` -> `ramp`) in staging, tune `PM2_INSTANCES` and `DB_MAX_POOL_SIZE` to match the MongoDB Atlas tier, and verify graceful shutdown + Redis failover.

---

## J. Final Verdict

1. **Is MongoDB connection pooling active?**  
   **Yes (implemented in code, unverified under live load).** `backend/src/config/db.ts` configures Mongoose pooling (`maxPoolSize: 75`, `minPoolSize: 15`, `maxIdleTimeMS: 30000`, `serverSelectionTimeoutMS: 15000`, `waitQueueTimeoutMS: 15000`) and monitors checkouts via CMAP events. Beware that 4 PM2 workers multiply pool totals to 300 max / 60 min connections.
2. **Is Redis actively being used?**  
   **Partially (implemented for select caches/auth/Socket.IO pub-sub, runtime connectivity unverified).** `REDIS_URL` is configured in `backend/.env` and Redis is used for CMS config, course catalog/detail, refresh-token/Firebase replay, signup OTP, sitemap XML, and `@socket.io/redis-adapter`. However, Redis is **not** used for rate limiting, analytics/offers/DPP-PYQ/test-series caching, Socket.IO live room state, auth user caching, HLS playback session checks, or background job queues.
3. **Are database indexes optimized?**  
   **No.** While core unique and lookup indexes exist, **18+ models contain duplicate/redundant indexes** and several hot queries (`Order` date-range analytics, `Review` public sort, `Doubt` student queries, `TestSubmission` email/submission history, and `DppPyq`/`TestSeries` regex filters) lack optimal indexes or bypass indexes with regexes.
4. **Is the backend ready for heavy concurrent traffic?**  
   **No.** It is likely adequate for light traffic (~100 concurrent users) once Redis is verified, **not** ready for 500–5,000 concurrent users due to the Express 5 `req.query` sanitizer bug, in-memory rate limiters and Socket.IO `liveRoomsState` split-brain across PM2 workers, unpaginated heavy catalog responses, per-segment MongoDB queries + sync `fs` calls on HLS video streaming, in-memory FFmpeg queues, and serving HLS video bandwidth directly from a single Hostinger VPS.
5. **What are the five most important things I should work on next?**  
   1. **Patch the Express 5 `req.query` NoSQL sanitizer bypass** (`securityMiddleware.ts`) and enforce Zod/string coercion on `GET` query filters.  
   2. **Move Socket.IO `liveRoomsState` and `express-rate-limit` stores to Redis** so PM2 cluster workers share consistent live classroom state and rate limits.  
   3. **Eliminate synchronous `fs` I/O and cache `PlaybackSession` + `User` auth lookups in Redis** (and offload HLS video/PDFs to object storage + CDN before scaling concurrent viewers).  
   4. **Clean up duplicate MongoDB indexes, add missing compound indexes (`Order`, `TestSubmission`, `Review`, `Doubt`), and enforce default projections/pagination** on `/courses`, `/test-series`, and `/dpp-pyq`.  
   5. **Add Redis health/latency to `/health/readiness` & `/health/metrics`, move FFmpeg transcoding to a durable BullMQ/Redis queue, and run `k6` load tests in staging** to verify capacity empirically.
