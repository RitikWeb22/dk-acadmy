# DK Academy JEE — Remaining Security Risks & Operational Follow-Ups

While 49 of 57 audit findings (including all 13 Critical code vulnerabilities) have been remediated and verified with automated regression tests, no application is hack-proof. The following remaining risks require manual infrastructure action, architectural migration, or ongoing operational discipline.

---

## 1. Manual Infrastructure & Repository Actions (High Priority)

| ID | Risk | Current Status | Required Action |
| :--- | :--- | :--- | :--- |
| **C-01 (History)** | Historical Git commits still contain the previously committed MongoDB Atlas URI from `backend/scripts/cleanCourses.cjs`. | Code fixed; Git history untouched | Rotate the Atlas DB password immediately and purge Git history with `git filter-repo`. |
| **H-17 (`.htaccess`)** | `.htaccess` and `backend/public/.htaccess` still contain `SecFilterEngine Off`, `SecFilterScanPOST Off`, and `E=noabort:1` (left untouched to avoid breaking live Hostinger/LiteSpeed routing without host testing). | Pending host-side test | Re-enable ModSecurity WAF and LiteSpeed timeouts on staging/host, add dotfile deny rules, and tighten `Access-Control-Allow-Origin "*"` on static PDFs. |
| **M-16 (CI / `.gitignore`)** | `.gitignore` currently excludes `.github/`, `scripts/`, and `.gitleaks.toml`, preventing Gitleaks CI and Dependabot from running on GitHub. | Pending repo owner decision | Un-ignore `.github/` and `.gitleaks.toml` and expand `.gitleaks.toml` / `check-secrets.cjs` rules (removing `dist/` from allowlist if `backend/dist/` stays tracked). |

## 2. Architectural Enhancements (Medium Priority)

| ID | Risk | Impact | Recommended Next Step |
| :--- | :--- | :--- | :--- |
| **M-10 (Public `/uploads`)** | Locally stored PDFs in `public/uploads` are still served statically at `/uploads` and `/api/v1/upload/file/:filename` without enrollment checks. | Anyone who knows or guesses a local PDF filename can download it without enrolling. | Migrate paid PDFs (notes, DPPs, solution sheets) to private storage (`storage/private/pdfs`) or signed Cloudinary URLs served behind `protect` + enrollment checks. |
| **M-11 (CSP `'unsafe-inline'` / `'unsafe-eval'`)** | Helmet CSP in `backend/src/app.ts` still permits `'unsafe-inline'` and `'unsafe-eval'` in `scriptSrc` for Razorpay/Google/inline loaders, and `frontend/index.html:22` uses an inline `onload` handler. | Weakens browser-level defense-in-depth if a future XSS bug is introduced. | Replace the inline `onload` in `frontend/index.html`, test Razorpay/GSI with CSP nonces, and remove `'unsafe-eval'` / `'unsafe-inline'`. |
| **M-07 (Legacy `strict: false` & `runValidators: false`)** | `DppPyq.ts`, `PdfImportHistory.ts`, and `QuestionBank.ts` retain `strict: false` to support flexible admin CMS metadata; some admin `update*` endpoints still use `runValidators: false`. | Authenticated staff accounts could store unvalidated extra fields. | Introduce explicit Zod schemas for all `PUT/PATCH` admin content endpoints and migrate schemas to `strict: true`. |
| **H-15 (Full Cookie-Only Auth Migration)** | `apiClient.ts` now sends `credentials: 'include'` and backend issues `HttpOnly` cookies, while retaining Bearer token storage in `localStorage` for backwards compatibility with existing frontend state and Socket.IO auth. | If XSS occurs, Bearer tokens in `localStorage` remain readable. | Complete full migration to `HttpOnly` cookie-only sessions + CSRF double-submit token and remove `localStorage` token mirroring and client-side `dk_gemini_api_key` storage. |
| **Admin MFA** | Password + lockout + session revocation are enforced, but TOTP/WebAuthn MFA is not yet implemented for `SUPER_ADMIN` / `ADMIN` accounts. | Compromised admin password could grant portal access until revoked. | Add TOTP (RFC 6238) MFA enrollment and verification for `ADMIN` and `SUPER_ADMIN` logins. |

## 3. Dependency Advisories Requiring Breaking Upgrades (Low / Contextual)

- **Frontend (`npm audit --omit=dev`):** 2 remaining transitive advisories (`@grpc/grpc-js <=1.13.5` via `@firebase/firestore`, and `ws 8.0.0-8.22.2` via `socket.io-client`). Both affect Node.js server-side transports (not browser WebSockets/fetch in a Vite SPA), and `npm audit fix --force` would downgrade `firebase` to v9 / `socket.io-client` to v4.2. Monitor upstream releases of `firebase` and `socket.io-client` for patched non-breaking versions.
- **Backend (`npm audit --omit=dev`):** **0 vulnerabilities**.
