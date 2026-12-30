# DK Academy JEE — Production Readiness Checklist & Runbook

## 1. Environment Setup
- Copy `backend/.env.example` → `backend/.env` and populate secrets (`MONGO_URI`, `JWT_SECRET`, `REDIS_URL`, `RAZORPAY_*`, `SMTP_*`).
- Copy `frontend/.env.example` → `frontend/.env` (`VITE_*` public values only — never server secrets).
- Set GitHub repository secret `MONGO_URI` for automated daily backups (`.github/workflows/backup-mongodb.yml`).

## 2. Deployment & Automated Rollback
- Single-command zero-downtime deploy with readiness verification & automatic rollback:
  ```bash
  bash scripts/deploy-with-rollback.sh main
  ```
- Process manager: `pm2 reload ecosystem.config.cjs --env production --update-env`
- Load balancer template: `nginx.conf.example` (`least_conn` + WebSocket upgrade for Socket.IO).

## 3. Health, Metrics & Alerts
| Endpoint | Purpose | Auth |
|---|---|---|
| `GET /api/v1/health` | Basic operational status | Public |
| `GET /api/v1/health/liveness` | Process alive check | Public |
| `GET /api/v1/health/readiness` | MongoDB + Redis ready check (`503` on drain/degraded) | Public |
| `GET /api/v1/health/metrics` | Memory, DB pool, Redis, Job Queue, Circuit Breakers, **p50/p95/p99 latency**, Tracing | Admin JWT |

## 4. Automated Backups & Restore
- Manual backup: `cd backend && npm run backup:db`
- Scheduled daily backup: `.github/workflows/backup-mongodb.yml` (`02:00 UTC`, 14-day artifact retention).
- Local retention: controlled by `BACKUP_RETENTION_DAYS` (default `7` days).

## 5. Observability & Tracing
- Structured JSON logs via **Pino** with 45+ redacted secret paths, `X-Request-Id`, `traceId`, and `spanId`.
- W3C `traceparent` propagation built in. To export spans to Grafana Tempo / Jaeger / Honeycomb / Datadog, set `OTEL_EXPORTER_OTLP_ENDPOINT`.
- Rolling p95 latency alerts log warnings when requests exceed `SLOW_API_THRESHOLD_MS` (`1500ms`) or global p95 exceeds `P95_ALERT_THRESHOLD_MS` (`1000ms`).

## 6. Security & Resilience Controls
- Passwords hashed with `bcryptjs` (cost 12), secure `HttpOnly` / `SameSite=Lax` / `Secure` (prod) cookies, deny-by-default RBAC.
- NoSQL injection sanitizer + Zod strict request validation + distributed Redis rate limiters.
- Redis-backed `Idempotency-Key` middleware on payment endpoints (`create-order`, `verify`, `admin-invoice`).
- Circuit breakers (`CLOSED`/`OPEN`/`HALF_OPEN`) on SMTP, Fast2SMS, and Meta WhatsApp API.
- RFC 9116 security contact at `/.well-known/security.txt`.

## 7. CI/CD & Testing
- `.github/workflows/ci.yml` runs backend build + resilience integration tests + frontend build on every push/PR to `main` or `staging`.
- Run locally:
  - Backend: `cd backend && npm run build && node --import tsx --test tests/resilience_and_observability.test.ts`
  - Frontend: `cd frontend && npm run build`
