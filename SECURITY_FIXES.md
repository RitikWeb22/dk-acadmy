# DK Academy JEE — Security Fixes Log

**Completion Date:** 2026-12-02  
**Audit Baseline:** [SECURITY_AUDIT_REPORT.md](./SECURITY_AUDIT_REPORT.md) (57 total findings: 13 Critical, 18 High, 16 Medium, 10 Low/Info)

---

## Summary of Remediations

| Severity | Discovered | Fixed in Code | Remaining / Manual Ops |
| :--- | :---: | :---: | :---: |
| **CRITICAL** | 13 | **13** | 0 code (1 manual op: rotate Atlas password & purge Git history for C-01) |
| **HIGH** | 18 | **17** | 1 infra/host (`.htaccess` WAF & LiteSpeed tuning requires live host verification) + 2 browser-shimmed frontend transitive deps |
| **MEDIUM** | 16 | **12** | 4 architectural/ops (CSP `'unsafe-inline'`, public `/uploads` migration to signed private downloads, `strict: false` legacy CMS docs, `.gitignore` CI/Gitleaks tracking) |
| **LOW / INFO** | 10 | **7** | 3 cleanup/ops (tracked upload PDFs in Git history, Razorpay test fallback in dev, `@types/*` in `backend/package.json`) |
| **Total** | **57** | **49** | **8** (documented in `SECURITY_REMAINING_RISKS.md`) |

---

## Phase 1 — Secrets, Authentication, Session Revocation & RBAC

- **C-01 (`backend/scripts/cleanCourses.cjs`):** Removed hardcoded MongoDB Atlas URI fallback; script now requires `process.env.MONGO_URI` and exits non-zero if unset.
- **C-02 (`backend/src/config/seedDB.ts`):** Removed all hardcoded weak fallback passwords (`ritik@123`, `admin123`, `teacher123`). Staff/Super Admin accounts are seeded only when explicit `INITIAL_*_PASSWORD` environment variables are provided (minimum 12 characters in production).
- **H-01, H-02, H-03 (`backend/src/middlewares/authMiddleware.ts`, `backend/src/models/User.ts`, `backend/src/app.ts`):**
  - Added `tokenVersion` and `passwordChangedAt` (`select: false`) to `User` schema; auto-incremented `tokenVersion` on every password update; added `User.toJSON` transform stripping `password`, `tokenVersion`, `passwordChangedAt`, and OTP fields.
  - Mounted a prototype-safe cookie parser in `app.ts`.
  - Removed `?token=` query-string authentication from `protect`.
  - Removed non-test stateless DB-bypass fallback in `protect`/`optionalProtect` (fails closed with `503`/`401`).
  - Added `HttpOnly`, `Secure` (prod), `SameSite=Lax` auth cookies alongside Bearer token backwards compatibility; `POST /api/v1/auth/logout` now increments `tokenVersion` to cryptographically revoke active JWTs.
  - `PUT /api/v1/auth/profile` now requires `currentPassword` to change password and strips password hashes from responses.
- **H-04 (`backend/src/controllers/authController.ts`):** `updateStudentByAdmin` enforces `student.role === 'STUDENT'`, preventing `COUNSELOR`/`ADMIN` from modifying or suspending `ADMIN`/`SUPER_ADMIN` accounts.
- **H-05 (`backend/src/controllers/authController.ts`):** `googleAuth` enforces `aud`/`azp` audience validation for both `id_token` and `accessToken` via Google TokenInfo and blocks silent Google OAuth takeover of privileged staff accounts.
- **H-06 (`backend/src/controllers/authController.ts`, `backend/src/utils/firebaseVerify.ts`):** `resetPasswordWithFirebase` checks `user.isSuspended` and enforces `maxAuthAgeSeconds: 900` (15-minute `auth_time` freshness).
- **H-18, L-06 (`backend/src/models/PhoneOtp.ts`, `backend/src/models/User.ts`):** Added `select: false` to `PhoneOtp.otpHash` (plus `max: 10` on `attempts`), `User.googleId`, `failedLoginAttempts`, and `lockUntil`.
- **M-01, M-02 (`backend/src/controllers/authController.ts`, `backend/src/routes/authRoutes.ts`):** Standardized generic responses on `forgotPassword` and `adminLogin` lockouts to prevent account enumeration; added IPv6-safe per-phone/per-email `otpIdentifierLimiter` (5 req / 15 min) on all recovery routes.
- **L-01 (`backend/src/controllers/authController.ts`):** Stripped password hashes from `createStudentByAdmin` and `updateProfile` JSON responses; removed `'password123'` fallback in `register`.

---

## Phase 2 — Business Logic, Paywalls, Answer-Key Gating, IDOR & Socket.IO

- **C-03, L-05, M-05 (`backend/src/controllers/lmsVideoController.ts`, `backend/src/routes/lmsVideoRoutes.ts`):**
  - Scoped HLS playback tokens with `purpose: 'hls_playback'` and enforced `decoded.videoId === req.params.videoId` + mandatory active `PlaybackSession` verification on master playlists, variant playlists, and `.ts` segments.
  - Validated `deviceFingerprint` in `sessionHeartbeat`.
  - Restricted `GET /api/v1/lms/videos/:id/status` to staff/admin roles.
- **C-04, C-05, H-07, H-08 (`backend/src/controllers/testSeriesController.ts`, `backend/src/routes/testSeriesRoutes.ts`):**
  - Mounted `optionalProtect` on `GET /` and `GET /submissions/:submissionId/status`.
  - Hid `Draft`/`Scheduled` tests and `unlockedStudents` from non-admins; enforced paywall locks and stripped answer keys & `solutionRelease` URLs on list and locked detail responses.
  - Required a verified `SUBMITTED` attempt (and elapsed `releaseDelayHours` when delayed) before returning answer keys/solutions to non-admins.
  - Verified ownership on `clientSubmissionId` lookups and `/submissions/:submissionId/status`; replaced `Math.random()` submission IDs with `crypto.randomBytes(10)`; restricted draft deletion to authenticated `req.user._id`.
- **C-06 (`backend/src/controllers/dppPyqController.ts`, `backend/src/routes/dppPyqRoutes.ts`):** Mounted `optionalProtect`, hid `Draft`/`Scheduled` sets from non-admins, and locked paid sets (stripping `questions`, `pdfUrl`, `solutionPdfUrl`, `videoUrl`).
- **C-07 (`backend/src/controllers/liveController.ts`):** Removed unauthenticated `req.body.userId` lookup; paid batch classrooms and non-existent rooms now require a verified JWT and server-side enrollment check.
- **C-08, H-09 (`backend/src/controllers/paymentController.ts`, `backend/src/controllers/couponController.ts`):** Removed unauthenticated `User` profile overwrite by `studentEmail`; enforced `coupon.applicableCourses` and `minCoursePrice`; restricted direct `apply: true` coupon counter mutation on `/coupons/validate` to `ADMIN`/`SUPER_ADMIN`.
- **C-09 (`backend/src/controllers/courseController.ts`, `courseRoutes.ts`, `freeLectureController.ts`, `freeLectureRoutes.ts`):** Mounted `optionalProtect`, blocked non-admin access to `draft`/`archived` content, and stripped `videoUrl`, `notesPdfUrl`, `dppPdfUrl`, `dppUrl`, and `mcqs` from locked/paid lectures for unenrolled users.
- **C-10, L-04 (`backend/src/sockets/socket.ts`):** Removed `*.vercel.app` wildcard and substring CORS matching; rate-limited `authenticate` and left prior rooms on re-auth; scoped full document broadcasts to `admin_room` and sanitized public broadcasts to safe metadata only (suppressing `Draft`/`Scheduled` items and `studentEmail`).
- **H-13 (`backend/src/controllers/reviewController.ts`, `backend/src/routes/reviewRoutes.ts`):** Required authentication on `POST /reviews`, verified `isVerifiedPurchase` against `enrolledCourses`, defaulted public `GET /reviews` to `APPROVED`, and stripped `studentEmail`.
- **H-14, M-06, M-08 (`analyticsRoutes.ts`, `analyticsController.ts`, `offerRoutes.ts`, `offerController.ts`, `doubtRoutes.ts`, `doubtController.ts`):** Restricted executive analytics and offers to `SUPER_ADMIN`/`ADMIN`, bounded analytics date range to 366 days, allowlisted offer fields (preventing mass assignment), and required authentication on `PUT /doubts/:id/like`.

---

## Phase 3 — Backend Infrastructure, CORS, Uploads, SSRF, Services, Models & Dependencies

- **H-12, M-02, L-02 (`app.ts`, `securityMiddleware.ts`, `errorMiddleware.ts`):** Removed `*.vercel.app` wildcard CORS, restricted `localhost` CORS to non-prod, enforced HTTPS-only `dkacademyjee.com` in prod; added prototype pollution blocking (`__proto__`, `constructor`, `prototype`) to `sanitizeObject`; tightened `globalApiLimiter` to `1000/15m`; masked unexpected `500` error details in production.
- **H-10, H-11, M-03, M-04, M-09 (`aiFormatController.ts`, `uploadRoutes.ts`, `uploadController.ts`, `uploadMiddleware.ts`, `videoUploadMiddleware.ts`, `mathImportRoutes.ts`):**
  - Validated `model` against `/^[a-zA-Z0-9_\-\.]{1,64}$/` in `aiFormatController.ts`.
  - Restricted `POST /api/v1/upload` to staff/admin roles; allowlisted `data:` URI MIME types (blocking `text/html` and `image/svg+xml`); validated `folder` & `resource_type`; expanded private IP/IPv6 checks; switched `GET /api/v1/upload/view-pdf` to `redirect: 'manual'` with per-hop allowlist validation; deleted local PDF copies across all 4 upload directories.
  - Enforced `AND` extension + MIME filtering in `uploadMiddleware.ts` and `videoUploadMiddleware.ts`.
  - Protected `/api/v1/math-import/validate` and `/normalize` with `protect` and a 100KB payload cap.
- **H-16, M-14, M-15, M-16, L-06, L-07 (`emailService.ts`, `pandocExtractor.ts`, `videoTranscodeService.ts`, `fileValidation.ts`, `sanitize.ts`, `backup-mongodb.js`, `Order.ts`, `WebhookEvent.ts`, `Video.ts`):**
  - Enabled SMTP TLS certificate verification (`rejectUnauthorized: true`, `minVersion: 'TLSv1.2'`), disabled plaintext OTP stdout logging in production, and HTML-escaped `displayName`.
  - Switched Pandoc to shell-free `execFile` with 30s timeout; added `-protocol_whitelist file` and timeouts to FFmpeg.
  - Fixed FD leak (`try/finally`) and `GIF87a`/`GIF89a` check in `fileValidation.ts`; floored pagination in `sanitize.ts`; fixed TypeScript syntax error in `backup-mongodb.js`.
  - Added `select: false` to `Order.signature`, `WebhookEvent.payload` (+ 90-day TTL index), and `Video.rawFilePath`/`hlsDirectory`, plus `enum` on `Order.paymentGateway`.
- **H-18 (Dependencies):** Ran safe `npm audit fix` in `backend/` (0 production vulnerabilities remaining) and `frontend/` (eliminated 1 critical + 4 moderate + 2 high advisories).

---

## Phase 4 — Frontend Security Hardening

- **C-11 (`CourseSyllabusModal.tsx`, `SyllabusModal.tsx`):** HTML-escaped all interpolated course/test/module/topic strings before `printWindow.document.write(...)`.
- **C-12, C-13 (`AuthContext.tsx`, `adminService.ts`):** Removed plaintext password persistence (`passwordHash`) and hardcoded `'password123'` defaults from `localStorage`; removed client-side `localStorage` fallback login and passwordless `aspirant@dkacademyjee.com` bypass; routed `changePassword` through `PUT /api/v1/auth/profile`.
- **H-15 (`AdminAuthContext.tsx`, `apiClient.ts`):** Added server-side `/auth/me` verification on admin mount (auto-clearing invalid/non-staff sessions) and enabled `credentials: 'include'` in `apiClient.ts` for `HttpOnly` cookie sessions.
- **M-12, M-13, L-09 (`exportUtils.ts`, `DynamicCustomPage.tsx`, `ContactManagementWorkspace.tsx`):** Neutralized CSV/Excel formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`); allowlisted CTA URL protocols and video embed hosts + iframe `sandbox` on `DynamicCustomPage`; added `noopener,noreferrer` to WhatsApp `window.open`.
