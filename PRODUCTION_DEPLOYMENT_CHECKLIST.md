# DK Academy JEE — Production Deployment Security Checklist

Complete every item below before deploying the hardened build to production.

---

## 1. Immediate Secret Rotation & Git Hygiene (BLOCKER)

- [ ] **Rotate MongoDB Atlas database user password** (`ritikweb30_db_user` previously committed in `backend/scripts/cleanCourses.cjs` history).
- [ ] **Purge Git history** using `git filter-repo` or BFG Repo-Cleaner to remove historical commits containing the Atlas URI and weak seed passwords, then force-push and invalidate old clones.
- [ ] **Rotate production secrets** if any copy of `backend/.env` was ever shared: `JWT_SECRET` (minimum 32+ random bytes), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `CLOUDINARY_API_SECRET`, `SMTP_PASS`, `FAST2SMS_API_KEY`, `LIVEKIT_API_SECRET`, `GEMINI_API_KEY`.
- [ ] **Remove misplaced tracked PDFs** from Git index (`backend/backend/public/uploads/*`, `backend/frontend/public/uploads/*`, `backend/frontend/dist/uploads/*`).
- [ ] **Enable CI security workflows** by tracking `.github/workflows/gitleaks.yml`, `.github/dependabot.yml`, `.gitleaks.toml`, and `scripts/check-secrets.cjs` in Git (remove exclusions in `.gitignore`).

## 2. Production Environment Variables

Verify on your hosting control panel (never commit `.env` to Git):

- [ ] `NODE_ENV=production`
- [ ] `JWT_SECRET` — cryptographically random >= 64 hex characters
- [ ] `MONGO_URI` — least-privilege Atlas user (`readWrite` on `dk_academy_jee` only, never `atlasAdmin`)
- [ ] `ALLOWED_ORIGINS` — exact comma-separated production origins (e.g. `https://dkacademyjee.com,https://www.dkacademyjee.com`), **never `*`**
- [ ] `GOOGLE_CLIENT_ID` — exact Google OAuth 2.0 Web Client ID (required for audience verification)
- [ ] `FIREBASE_PROJECT_ID` — exact Firebase project ID (required for phone OTP reset)
- [ ] `SMTP_HOST`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER`, `SMTP_PASS` (required; console OTP fallback is disabled in production)
- [ ] `RAZORPAY_KEY_ID` (live `rzp_live_*`), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`
- [ ] `VITE_RAZORPAY_KEY_ID` (live `rzp_live_*`) set in frontend build environment
- [ ] `ALLOW_DEV_ADMIN_BYPASS` — **must NOT be set** in production
- [ ] `INITIAL_SUPERADMIN_PASSWORD` / `INITIAL_ADMIN_PASSWORD` / `INITIAL_DKSIR_PASSWORD` / `INITIAL_TEACHER_PASSWORD` — only set during initial bootstrap (>= 12 chars), then unset after accounts exist

## 3. Infrastructure, Reverse Proxy & `.htaccess`

- [ ] **HTTPS Enforcement:** Force HTTP → HTTPS 301 redirect at reverse proxy / Cloudflare / Apache; confirm HSTS header is served.
- [ ] **Re-enable WAF & Timeouts (`.htaccess` & `backend/public/.htaccess`):** Remove `SecFilterEngine Off`, `SecFilterScanPOST Off`, `E=verifycaptcha:off`, `E=noabort:1`, `E=noconntimeout:1` after verifying normal API/upload traffic with your hosting provider.
- [ ] **Block Dotfiles & Sensitive Paths:** Add Apache/Nginx deny rules for `.env`, `.git`, `*.log`, and `storage/private`.
- [ ] **MongoDB Atlas Network Access:** Restrict IP Access List to your production server's static outbound IP(s) only — **remove `0.0.0.0/0`**.
- [ ] **Server Firewall & SSH:** Restrict SSH (port 22) to key-based auth only (`PasswordAuthentication no`), disable root SSH login, and close all unnecessary ports (never expose MongoDB 27017 or Redis 6379 publicly).

## 4. Backups, Encryption & Restore Testing

- [ ] **Schedule automated encrypted backups** (Atlas Continuous Backup / Snapshots + encrypted off-site dump via `backend/scripts/backup-mongodb.js` encrypted with `gpg` or KMS, `chmod 600`).
- [ ] **Verify disaster recovery:** Perform a non-destructive restore drill to a staging database and verify user, order, course, and test-series integrity.
- [ ] **Avoid CLI URI arguments:** Pass `MONGO_URI` via environment variable or config file rather than `--uri="..."` on the command line (prevents exposure in `ps aux`).

## 5. Post-Deployment Smoke & Security Checks

- [ ] Run `npm run build` in both `backend/` and `frontend/` and confirm exit code 0.
- [ ] Confirm `GET /api/v1/health` returns `200` and `Access-Control-Allow-Origin` is NOT echoed for `https://evil.vercel.app`.
- [ ] Confirm `GET /api/v1/test-series` and `GET /api/v1/dpp-pyq` do NOT return `correctAnswer`, `correctKey`, `unlockedStudents`, or `Draft` items when unauthenticated.
- [ ] Confirm `POST /api/v1/auth/logout` immediately invalidates the previous JWT on `GET /api/v1/auth/me` (`401`).
- [ ] Confirm `GET /api/v1/lms/stream/<paidVideoId>/master.m3u8` rejects a standard student login JWT with `403`.
