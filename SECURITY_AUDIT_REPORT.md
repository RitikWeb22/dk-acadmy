# DK Academy JEE — Production Security Audit Report

**Audit Date:** 2026-12-02  
**Scope:** Full-stack read-only security inspection of `backend/`, `frontend/`, root deployment configs (`.htaccess`, `ecosystem.config.cjs`, `scripts/`), Mongoose schemas, Socket.IO gateway, file upload/download flows, payment integrations, and `npm audit` dependencies.  
**Status:** Read-only audit complete. Awaiting review before Phase 1–4 remediation.

---

## Executive Summary

| Severity | Count | Key Risk Areas |
| :--- | :---: | :--- |
| **CRITICAL** | **13** | Committed MongoDB credentials, hardcoded Super Admin fallback passwords, paid video/test/DPP/PYQ/course paywall & answer-key bypasses, unauthenticated LiveKit impersonation, unauthenticated user profile overwrite, Socket.IO answer-key broadcast leak, Stored XSS (`document.write`), plaintext passwords in `localStorage` |
| **HIGH** | **18** | No JWT revocation on logout/password change, `req.query.token` leakage, `COUNSELOR` privilege escalation over `SUPER_ADMIN`, Google OAuth `accessToken` audience bypass, test submission IDOR & draft deletion, coupon applicability bypass & exhaustion DoS, arbitrary `data:` URI HTML/SVG upload, Gemini SSRF via `model`, permissive CORS (`*.vercel.app` + credentials), unauthenticated auto-approved reviews + PII leak, `directoryProtect` over-privileging, client-side auth bypass (`aspirant@dkacademyjee.com`), client-side-only admin route guard, JWT/API keys in `localStorage`, SMTP TLS disabled (`rejectUnauthorized: false`), plaintext OTPs logged to stdout, ModSecurity/LiteSpeed WAF disabled in `.htaccess`, `PhoneOtp.otpHash` missing `select: false`, `npm audit` high/critical advisories |
| **MEDIUM** | **16** | Account enumeration on recovery/login, per-phone OTP rate limits missing, upload filter `OR` logic & unvalidated chunk extensions, unauthenticated blind SSRF redirect in `/upload/view-pdf`, unauthenticated video transcoding status leak, analytics date-loop DoS, mass assignment + `runValidators: false` + `strict: false` schemas, unauthenticated doubt spam/like manipulation, unauthenticated math-import DoS, public `/uploads` without auth, CSV formula injection, unvalidated dynamic `href`/`iframe` URLs, missing student route guards, email HTML injection, Pandoc shell execution / FFmpeg missing timeout & protocol whitelist, broken & unencrypted backup script, Gitleaks/CI excluded by `.gitignore` |
| **LOW / INFO** | **10** | Missing string coercion on `req.query` filters, Socket.IO `authenticate` rate limit & room cleanup, `deviceFingerprint` ignored on heartbeat, `createStudentByAdmin`/`updateProfile` returning password hash, production 500 error message leakage, `fileValidation.ts` edge cases, SMS fetch timeouts, hardcoded Razorpay test fallback & staff PII in bundle, missing `noopener,noreferrer` on one `window.open`, misplaced upload PDFs tracked in Git |
| **Total** | **57** | — |

---

## CRITICAL Findings

### C-01: Hardcoded MongoDB Atlas Credentials Committed to Git
- **Location:** `backend/scripts/cleanCourses.cjs:6-8` (tracked in Git)
- **Details:** A fallback `MONGO_URI` contains embedded MongoDB Atlas username and password credentials (`mongodb+srv://<redacted>:<redacted>@cluster0.bpriw9o.mongodb.net/dk_academy_jee`).
- **Impact:** Complete database read/write/delete compromise for anyone with repository access.
- **Remediation:** Rotate the MongoDB Atlas password immediately, remove the hardcoded URI fallback, and purge the secret from Git history (e.g., `git filter-repo`).

### C-02: Hardcoded Weak Fallback Passwords for Super Admin & Teacher Accounts
- **Location:** `backend/src/config/seedDB.ts:14, 28, 42, 56` (also compiled in `backend/dist/config/seedDB.js`)
- **Details:** `seedInitialDatabase()` runs automatically on every server startup (including `production`) and creates 3 `SUPER_ADMIN` accounts and 1 `TEACHER` account using weak hardcoded fallback passwords if `INITIAL_*_PASSWORD` environment variables are unset.
- **Impact:** Trivial full administrative takeover on fresh deployments.
- **Remediation:** Never seed default passwords in production; require explicit env vars or one-time CLI bootstrap with cryptographically random passwords.

### C-03: LMS HLS Video Streaming Token Scope Bypass (Any Valid JWT Streams Any Paid Video)
- **Location:** `backend/src/controllers/lmsVideoController.ts:393-556`, `backend/src/routes/lmsVideoRoutes.ts:51-62`
- **Endpoints:** `GET /api/v1/lms/stream/:videoId/master.m3u8`, `/:playlistName.m3u8`, `/:segmentName.ts`
- **Details:** All three HLS streaming handlers verify the JWT signature but never verify (a) that `decoded.videoId === req.params.videoId` or (b) that the token is a scoped playback token (`purpose: 'hls_playback'`) rather than a standard login JWT. Because a standard login JWT has no `sessionId`, the `PlaybackSession` revocation check is also bypassed.
- **Impact:** Any logged-in student (or anyone with a free preview playback token) can stream every paid video on the platform.

### C-04: Unauthenticated Paywall, Answer Key, Scheduled Release & Draft Bypass on `GET /api/v1/test-series`
- **Location:** `backend/src/routes/testSeriesRoutes.ts:66`, `backend/src/controllers/testSeriesController.ts:1160-1280`
- **Details:**
  1. Zero `isPaidTest` / enrollment / `unlockedStudents` enforcement — returns full `questions` for paid tests to unauthenticated users.
  2. Appending `?includeSolutions=true` or `?view=solutions|review|results` sets `allowSolutions = true` without verifying authentication, submission, or `solutionRelease.releaseDelayHours`, exposing `correctAnswer`, `numericalAnswer`, `explanation`, `shortcutTrick`, `solutionRelease.pdfUrl`, and `videoUrl`.
  3. No default `status: 'Published'` filter — exposes `Draft` and future `Scheduled` exams publicly.
  4. Leaks `unlockedStudents` arrays publicly.

### C-05: Pre-Submission Answer Key Leak & Solution URL Leak on Locked Paid Tests (`GET /api/v1/test-series/:id`)
- **Location:** `backend/src/routes/testSeriesRoutes.ts:67`, `backend/src/controllers/testSeriesController.ts:1391-1467`
- **Details:**
  1. When `isSolutionDelayed` is false, passing `?includeSolutions=true` returns all answer keys before the student submits the test.
  2. For locked paid tests (`isPaidTest && !hasPurchased`), `raw.questions` is cleared, but `raw.solutionRelease` (`pdfUrl`, `videoUrl`) and `raw.unlockedStudents` remain exposed.
  3. Non-admins can fetch `Draft` and future `Scheduled` test series by ID/slug.

### C-06: Unauthenticated Paywall, Answer Key & Draft/Scheduled Leak on `/api/v1/dpp-pyq`
- **Location:** `backend/src/routes/dppPyqRoutes.ts:130-131`, `backend/src/controllers/dppPyqController.ts:238-376`
- **Endpoints:** `GET /api/v1/dpp-pyq`, `GET /api/v1/dpp-pyq/:id`
- **Details:** Both routes are completely unauthenticated and return full `questions` (including `correctKey`, `numericalAnswer`, `stepSolution`, `dkSirShortcut`, `videoUrl`, `pdfUrl`, `solutionPdfUrl`) for paid (`isFree: false` / `accessMode: 'paid'`) sets as well as `Draft` and `Scheduled` sets.

### C-07: Live Classroom Enrollment Bypass & Unauthenticated User/Admin Impersonation (`POST /api/v1/live/token`)
- **Location:** `backend/src/routes/liveRoutes.ts:37`, `backend/src/controllers/liveController.ts:78-110`
- **Details:** When unauthenticated, `getLiveToken` trusts `req.body.userId` to look up any `User` in MongoDB. Supplying an enrolled student's `_id` or any `ADMIN`/`TEACHER` `_id` mints a valid 6-hour LiveKit token for any paid batch classroom.

### C-08: Unauthenticated Arbitrary User Profile Overwrite (`POST /api/v1/payment/create-order`)
- **Location:** `backend/src/routes/paymentRoutes.ts:66`, `backend/src/controllers/paymentController.ts:185-214`
- **Details:** When `!req.user && studentEmail`, `createOrder` executes `User.findOneAndUpdate({ email: studentEmail }, { $set: userUpdates })` prior to payment, allowing unauthenticated attackers to overwrite any user's phone, parent details, address, DOB, and target exam, and pollute their `/my-orders` list.

### C-09: Paid Course & Lecture Video/PDF URLs Leaked Publicly + Draft/Archived Exposure
- **Location:** `backend/src/controllers/courseController.ts:126-434`, `backend/src/controllers/freeLectureController.ts:513-616`
- **Endpoints:** `GET /api/v1/courses`, `GET /api/v1/courses/:slug`, `GET /api/v1/free-lectures`, `GET /api/v1/free-lectures/:id`
- **Details:** Paid/locked lectures (`isFree: false`, `isLocked: true`) expose raw `videoUrl`, `notesPdfUrl`, `dppPdfUrl`, and `mcqs` to unauthenticated visitors. Additionally, `?includeDrafts=true` / `?status=draft` works without admin auth.

### C-10: Global Socket.IO Broadcasts Leak Unsanitized Answer Keys, Drafts & Paid Content
- **Location:** `backend/src/sockets/socket.ts:215-343` (called from `testSeriesController`, `dppPyqController`, `courseController`, `freeLectureController`)
- **Details:** Socket.IO permits unauthenticated connections and emits full Mongoose documents (`test_series:*`, `dpp_pyq:*`, `course:*`, `free_lecture:*`) via `io.emit(...)` to all connected clients, leaking answer keys, draft tests, and paid content URLs in real time.

### C-11: Stored XSS via Unescaped `document.write()` in Printable Syllabus Modals
- **Location:**
  - `frontend/src/components/courses/CourseSyllabusModal/CourseSyllabusModal.tsx:327-376`
  - `frontend/src/components/testSeries/SyllabusModal/SyllabusModal.tsx:358-443`
- **Details:** Both modals open a same-origin `about:blank` window and write unescaped backend/CMS strings directly into `document.write(...)`, enabling arbitrary JS execution in the app origin (exfiltrating `localStorage` tokens and performing authenticated actions).

### C-12: Plaintext Passwords Stored in `localStorage` & Hardcoded Default Passwords
- **Location:**
  - `frontend/src/services/adminService.ts:661-666, 1072, 1121`
  - `frontend/src/context/AuthContext.tsx:96, 790, 917, 984, 1198-1210`
- **Details:** Admin and student plaintext passwords (and hardcoded `'password123'` defaults) are written to `localStorage` (`dk_academy_admin_accounts_v1`, `dk_academy_user_accounts`), and `changePassword` mutates `localStorage` without calling the backend.

### C-13: Client-Side Auth Bypass & Passwordless Fallback Login in `AuthContext`
- **Location:** `frontend/src/context/AuthContext.tsx:694-821, 1252-1287`
- **Details:** When `POST /auth/login` fails, `loginWithCredentials` falls through to a client-side `localStorage` login check, and hardcodes passwordless authentication for `aspirant@dkacademyjee.com`.

---

## HIGH Findings

| ID | Finding | Location |
| :--- | :--- | :--- |
| **H-01** | **No JWT Revocation on Logout, Password Change, or Reset** — 7-day JWTs remain valid indefinitely; `PUT /auth/profile` allows password change without `currentPassword`; no `tokenVersion`/`passwordChangedAt` check; `cookie-parser` not mounted in `app.ts`. | `backend/src/middlewares/authMiddleware.ts`, `backend/src/controllers/authController.ts:461-487, 575-577, 1510-1522`, `backend/src/app.ts` |
| **H-02** | **Auth Token Accepted in URL Query String (`req.query.token`)** — Leaks JWTs into access logs, proxy logs, browser history, and `Referer` headers. | `backend/src/middlewares/authMiddleware.ts:31-33` |
| **H-03** | **Stateless Fallback Bypasses DB Suspension/Deletion Check** — If DB is disconnected or `decoded.id` is not an ObjectId, `protect` trusts `decoded.role` without DB verification. | `backend/src/middlewares/authMiddleware.ts:65-88` |
| **H-04** | **Privilege Escalation: `COUNSELOR` Can Suspend/Modify `SUPER_ADMIN` via `updateStudentByAdmin`** — Endpoint authorizes `COUNSELOR` but never checks `student.role === 'STUDENT'`. | `backend/src/routes/authRoutes.ts:208-209`, `backend/src/controllers/authController.ts:743-807` |
| **H-05** | **Google OAuth `accessToken` Audience Bypass** — `googleAuth` accepts any Google `accessToken` without verifying `aud`/`azp` matches DK Academy's `GOOGLE_CLIENT_ID`; `id_token` `aud` check is skipped if env var is unset. | `backend/src/controllers/authController.ts:153-168` |
| **H-06** | **Firebase Password Reset Ignores `isSuspended` & `auth_time` Freshness** — Suspended accounts can reset passwords and obtain fresh JWTs; stale Firebase tokens can be replayed. | `backend/src/controllers/authController.ts:1628-1645`, `backend/src/utils/firebaseVerify.ts:72-82` |
| **H-07** | **Test Submission IDOR (`clientSubmissionId`), Victim Draft Deletion & Unlimited Re-Submission** — Passing another student's `submissionId` returns their score & unlocked answer keys; unauthenticated submit can delete an authenticated student's autosave draft. | `backend/src/controllers/testSeriesController.ts:2152-2189, 2291-2292` |
| **H-08** | **Unauthenticated IDOR on Submission Status & Weak Guest Submission IDs** — `/submissions/:submissionId/status` has no auth/ownership check; `guest-` submissions bypass ownership in `/solution`. | `backend/src/routes/testSeriesRoutes.ts:73-74`, `backend/src/controllers/testSeriesController.ts:2594-2710` |
| **H-09** | **Coupon `applicableCourses` Bypass & Coupon Exhaustion DoS** — `applicableCourses` is never checked in `createOrder` or `validateAndApplyCoupon`; calling `/coupons/validate` with `apply: true` increments `usedCount` without payment; `minCoursePrice` bypassed when price is 0/omitted. | `backend/src/controllers/paymentController.ts:74-95`, `backend/src/controllers/couponController.ts:218-300` |
| **H-10** | **Arbitrary `data:` URI (HTML/SVG) Upload by Students & Orphaned Local PDF Copies** — `POST /api/v1/upload` allows any `STUDENT` to upload arbitrary `data:` URIs to Cloudinary with client-controlled `folder`/`resource_type`; `deleteMedia` only deletes 2 of 4 local PDF copies. | `backend/src/routes/uploadRoutes.ts:92`, `backend/src/controllers/uploadController.ts:50-70, 181-214, 336-345` |
| **H-11** | **SSRF / Path Injection via Unvalidated `model` Parameter in `formatMathWithAi`** — Unvalidated `req.body.model` interpolated directly into Google Generative Language API URL. | `backend/src/controllers/aiFormatController.ts:109, 138, 292, 372` |
| **H-12** | **Permissive CORS & Socket.IO Allowlist (`*.vercel.app`, `localhost`, plain `http://` with `credentials: true`)** — Any attacker-controlled Vercel preview domain can issue credentialed cross-origin requests; `socket.ts` uses substring `includes()`. | `backend/src/app.ts:205-242`, `backend/src/sockets/socket.ts:30-40` |
| **H-13** | **Unauthenticated Review Creation Auto-Approved (`isVerifiedPurchase: true`) + Public `studentEmail` PII & Hidden Review Leak** | `backend/src/routes/reviewRoutes.ts:46-47`, `backend/src/controllers/reviewController.ts:15-124` |
| **H-14** | **Over-Privileged `directoryProtect` on Analytics & Offers + Mass Assignment** — `TEACHER`/`COUNSELOR` can access full financial analytics and create/modify/delete offers (`Object.assign(existing, req.body)`). | `backend/src/routes/analyticsRoutes.ts:8`, `backend/src/routes/offerRoutes.ts:16-18`, `backend/src/controllers/offerController.ts:107-146` |
| **H-15** | **Client-Side Only Admin Route Guard & `localStorage` Token/API-Key/Paywall Exposure** — `AdminAuthContext` trusts unverified `localStorage` JSON; JWTs and `dk_gemini_api_key` stored in `localStorage`; paid BITSAT/DPP/PYQ/LMS unlock flags read from `localStorage`. | `frontend/src/context/AdminAuthContext.tsx`, `frontend/src/services/apiClient.ts`, `frontend/src/pages/{Bitsat,DPP,PYQ,Lms}/*` |
| **H-16** | **SMTP TLS Validation Disabled (`rejectUnauthorized: false`) & Plaintext OTPs Logged to `stdout`** — MITM risk on SMTP + OTP leakage in logs if `SMTP_PASS` is empty even in production. | `backend/src/services/emailService.ts:30-32, 54-61` |
| **H-17** | **ModSecurity WAF & LiteSpeed Bot/Timeout Protections Disabled Globally in `.htaccess`** | `.htaccess:11-25`, `backend/public/.htaccess:11-25` |
| **H-18** | **`PhoneOtp.otpHash` Missing `select: false` & Vulnerable Production Dependencies (`npm audit`)** — Backend: 4 high (`mongoose`, `engine.io`, `ws`); Frontend: 14 vulns (1 critical, 9 high, 4 moderate including `react-router`, `ws`, `shadcn`/`minimatch`). | `backend/src/models/PhoneOtp.ts:22-25`, `backend/package-lock.json`, `frontend/package-lock.json` |

---

## MEDIUM Findings

| ID | Finding | Location |
| :--- | :--- | :--- |
| **M-01** | **Account Enumeration** on `check-recovery-phone`, `forgot-password`, `register`, and `admin-login` lockouts. | `backend/src/controllers/authController.ts:48, 57, 408-412, 1166-1172, 1557-1561` |
| **M-02** | **Missing Per-Phone OTP Rate Limiting & Weak Global Limiter (`10000/15m`) & Prototype Pollution Keys in `sanitizeObject`** | `backend/src/routes/authRoutes.ts:43-49`, `backend/src/middlewares/securityMiddleware.ts:10-76` |
| **M-03** | **Upload Filter `OR` Logic & Unvalidated Video Chunks** — `uploadPdfMiddleware` and `uploadRawVideo` accept spoofed MIME OR extension; `uploadVideoChunk` has no `fileFilter`; `uploadChunk` passes unvalidated extension to FFmpeg. | `backend/src/middlewares/uploadMiddleware.ts:10-21`, `backend/src/middlewares/videoUploadMiddleware.ts:29-63`, `backend/src/controllers/lmsVideoController.ts:185` |
| **M-04** | **Unauthenticated Blind SSRF on Redirect in `GET /api/v1/upload/view-pdf`** — Uses `redirect: 'follow'` before checking destination host. | `backend/src/routes/uploadRoutes.ts:144-180` |
| **M-05** | **Unauthenticated Video Transcoding Status & Playlist URL Leak** (`GET /api/v1/lms/videos/:id/status`). | `backend/src/routes/lmsVideoRoutes.ts:74`, `backend/src/controllers/lmsVideoController.ts:684-696` |
| **M-06** | **Event-Loop DoS via Unbounded Date Range Loop in `GET /api/v1/analytics`**. | `backend/src/controllers/analyticsController.ts:34-36, 101-104` |
| **M-07** | **Mass Assignment, `runValidators: false`, and `strict: false` Mongoose Schemas** across Course, TestSeries, DppPyq, FreeLecture, QuestionBank, PdfImportHistory. | `courseController.ts`, `testSeriesController.ts`, `dppPyqController.ts`, `freeLectureController.ts`, `DppPyq.ts`, `QuestionBank.ts`, `PdfImportHistory.ts` |
| **M-08** | **Unauthenticated Doubt Spam & Arbitrary Like Manipulation** (`POST /doubts`, `PUT /doubts/:id/like`). | `backend/src/routes/doubtRoutes.ts:57, 60`, `backend/src/controllers/doubtController.ts:72-125, 222-257` |
| **M-09** | **Unauthenticated CPU/Memory Exhaustion on `/api/v1/math-import/validate` & `/normalize`** (inherits 15MB global JSON limit). | `backend/src/routes/mathImportRoutes.ts:178-217`, `backend/src/app.ts:257` |
| **M-10** | **Unauthenticated Public Access to `/uploads` & `/api/v1/upload/file/:filename`** (serves all local PDFs/media without auth). | `backend/src/app.ts:264-278`, `backend/src/routes/uploadRoutes.ts:98-117` |
| **M-11** | **Weak CSP (`'unsafe-inline'`, `'unsafe-eval'`) & Global 15MB Body Limit**. | `backend/src/app.ts:71-84, 257-258`, `frontend/index.html:22` |
| **M-12** | **CSV / Formula Injection in Admin Excel Export** (`=`, `+`, `-`, `@` unescaped). | `frontend/src/utils/exportUtils.ts:16-33` |
| **M-13** | **Unvalidated Dynamic `href` and `<iframe>` URLs (`javascript:` URI / arbitrary embeds)** & Missing Student Route Guards in `App.tsx`. | `DynamicCustomPage.tsx`, `SplitHero.tsx`, `PromotionalPopupModal.tsx`, `VideoSolutionModal.tsx`, `CourseCurriculumLMS.tsx`, `PYQVideoModal.tsx`, `App.tsx` |
| **M-14** | **HTML Injection in Password-Reset Email Template** (`displayName` unescaped). | `backend/src/services/emailService.ts:52, 105` |
| **M-15** | **Pandoc Shell Execution & FFmpeg Missing Timeout / `-protocol_whitelist file` / Raw File Cleanup**. | `backend/src/services/mathImport/pandocExtractor.ts:62-63`, `backend/src/services/videoTranscodeService.ts:16, 183, 212` |
| **M-16** | **Broken & Unencrypted DB Backup Script, CLI URI Exposure in DR Doc, & CI/Gitleaks Excluded by `.gitignore`**. | `backend/scripts/backup-mongodb.js:85`, `docs/BACKUP_RESTORE.md:45-67`, `.gitignore:16-26`, `.gitleaks.toml` |

---

## LOW / INFORMATIONAL Findings

| ID | Finding | Location |
| :--- | :--- | :--- |
| **L-01** | `createStudentByAdmin` and `updateProfile` can return raw Mongoose doc containing `password` hash in JSON response. | `backend/src/controllers/authController.ts:584, 736` |
| **L-02** | Controllers return raw `error.message` on `500` responses, leaking internal DB/filesystem details in production. | Multiple controllers & `backend/src/middlewares/errorMiddleware.ts:96` |
| **L-03** | Missing `String(...)` coercion on `req.query` filter parameters (CastError / array parameter pollution). | Multiple controllers |
| **L-04** | Socket.IO `authenticate` event not rate-limited and does not leave previous rooms on re-authentication. | `backend/src/sockets/socket.ts:122-140` |
| **L-05** | `deviceFingerprint` ignored in `sessionHeartbeat`. | `backend/src/controllers/lmsVideoController.ts:561-591` |
| **L-06** | Sensitive model fields missing `select: false` (`Order.signature`, `WebhookEvent.payload` + missing TTL, `PlaybackSession.*`, `User.googleId/lockUntil`, `Video.rawFilePath/hlsDirectory`). | `backend/src/models/*` |
| **L-07** | `fileValidation.ts` FD leak risk (no `try/finally`), loose DOCX/GIF magic byte checks; `smsService.ts` missing fetch timeouts; `sanitize.ts` fractional pagination. | `backend/src/utils/fileValidation.ts`, `smsService.ts`, `sanitize.ts` |
| **L-08** | Hardcoded Razorpay test fallback (`rzp_test_*`) and pre-seeded staff PII in frontend bundle. | `frontend/src/services/paymentService.ts:73`, `frontend/src/services/adminService.ts:149-305` |
| **L-09** | Missing `noopener,noreferrer` on `window.open` in `ContactManagementWorkspace.tsx:409`. | `frontend/src/components/admin/ContactManagement/ContactManagementWorkspace.tsx:409` |
| **L-10** | Misplaced PDF upload directories tracked in Git (`backend/backend/public/uploads/`, `backend/frontend/*/uploads/`); `@types/*` in `backend/package.json` `dependencies`. | Git index, `backend/package.json` |

---

## Verified Positive Security Controls

- Razorpay webhook uses `express.raw()` before `express.json()`, verifies `X-Razorpay-Signature` with `crypto.timingSafeEqual`, and deduplicates via `WebhookEvent`.
- `submitTestSeries` computes scores, accuracy, and counts server-side from `test.questions` (does not trust client-supplied marks).
- Path traversal guards (`path.basename` + `path.resolve().startsWith(baseDir + path.sep)`) are present in `uploadRoutes.ts`, `uploadController.ts`, and `lmsVideoController.ts`.
- Frontend `vite.config.ts` sets `sourcemap: false`, KaTeX uses `trust: false`, and `mathEvaluator.ts` avoids `eval()`/`new Function()`.
- `exportToPDF` in `exportUtils.ts` HTML-escapes fields before `document.write()`.

---

## Recommended Phased Remediation Plan

1. **Phase 1 — Immediate Secrets, Auth & Access Control Hardening (Critical/High)**
   - Remove hardcoded MongoDB credentials from `cleanCourses.cjs` and weak default passwords from `seedDB.ts`.
   - Harden `authMiddleware.ts` & `authController.ts`: add `tokenVersion` / `passwordChangedAt` revocation on logout & password change, require `currentPassword` on self-service password update, remove `req.query.token` and unsafe stateless fallback, fix `COUNSELOR` -> `SUPER_ADMIN` escalation in `updateStudentByAdmin`, enforce Google OAuth `aud` validation, check `isSuspended` + `auth_time` on Firebase reset, prevent account enumeration, add per-phone OTP rate limits, and strip `password` hash from responses.
   - Add `HttpOnly`, `Secure`, `SameSite` cookie support (`cookie-parser`) while preserving Bearer token backwards compatibility.
2. **Phase 2 — Business Logic, Paywall, Answer-Key & Socket.IO Protection (Critical/High)**
   - Enforce scoped `purpose: 'hls_playback'` + `videoId` binding + mandatory `PlaybackSession` check on all LMS HLS streaming endpoints.
   - Enforce paywall, `status: 'Published'`, ownership, submission-required answer-key gating, and scheduled solution release delays on `test-series`, `dpp-pyq`, `courses`, and `free-lectures`.
   - Fix `live/token` (remove unauthenticated `req.body.userId` trust), `payment/create-order` (stop unauthenticated user profile overwrites), `coupons` (`applicableCourses` + prevent exhaustion DoS), `reviews` (require auth + stop auto-verifying unauthenticated reviews + strip `studentEmail`), `doubts`, `analytics` (admin-only + bounded date loop), `offers` (admin-only + Zod schema), and `testSeries` submission IDOR/draft deletion.
   - Sanitize or scope Socket.IO broadcasts so answer keys, drafts, and paid URLs are never emitted to unauthenticated sockets.
3. **Phase 3 — Backend Hardening, Uploads, SSRF, Models & Dependencies (High/Medium)**
   - Lock down CORS (`app.ts` & `socket.ts` — remove `*.vercel.app` wildcard and production `localhost`), tighten `sanitizeInputs` against prototype pollution, add `model` allowlist in `aiFormatController.ts`, fix redirect SSRF in `/upload/view-pdf`, restrict `POST /api/v1/upload` to staff + validate `data:` URI MIME types + delete all local PDF copies, harden `uploadMiddleware.ts` & `videoUploadMiddleware.ts` (`AND` MIME+ext + magic bytes), protect `/lms/videos/:id/status` and `/math-import/*`.
   - Fix `emailService.ts` (enable TLS verification, stop logging OTPs in production, escape HTML), harden `pandocExtractor.ts` (`execFile` + timeout) & `videoTranscodeService.ts` (timeout + `-protocol_whitelist file`), fix `PhoneOtp.otpHash` & other model `select: false` / `strict` settings, fix `backup-mongodb.js`, and run `npm audit fix` (safe non-breaking updates).
4. **Phase 4 — Frontend Hardening & Regression Security Test Suite (Critical/High/Medium)**
   - Fix Stored XSS in `CourseSyllabusModal.tsx` and `SyllabusModal.tsx`.
   - Remove plaintext password storage, `dk_academy_user_accounts` / `dk_academy_admin_accounts_v1` credential caches, and passwordless fallback login from `AuthContext.tsx` and `adminService.ts`.
   - Verify admin sessions server-side in `AdminAuthContext.tsx`, fix CSV formula injection in `exportUtils.ts`, sanitize dynamic `href`/`iframe` URLs, remove hardcoded Razorpay test key fallback, and add `noopener,noreferrer`.
   - Write and run an automated security regression test suite covering auth, RBAC, IDOR, paywalls, answer-key leaks, NoSQL injection, SSRF, uploads, coupons, and XSS sanitization, then produce `SECURITY_FIXES.md`, `SECURITY_TEST_RESULTS.md`, `PRODUCTION_DEPLOYMENT_CHECKLIST.md`, and `SECURITY_REMAINING_RISKS.md`.
