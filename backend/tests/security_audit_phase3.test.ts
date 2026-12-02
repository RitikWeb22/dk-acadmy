import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase3_test_jwt_secret_minimum_32_characters_long_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { app } = await import('../src/app.js');
const { Order } = await import('../src/models/Order.js');
const { WebhookEvent } = await import('../src/models/WebhookEvent.js');
const { Video } = await import('../src/models/Video.js');
const { getPagination } = await import('../src/utils/sanitize.js');

const startEphemeralServer = async () => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
};

const signRoleToken = (role: string, id = 'test_mock_p3') =>
  jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET!, { algorithm: 'HS256', expiresIn: '1h' });

describe('Phase 3 Security Hardening — CORS, Uploads, SSRF, Email, Pandoc/FFmpeg & Models', () => {
  it('H-12: CORS rejects arbitrary *.vercel.app origins', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        headers: { Origin: 'https://evil-attacker.vercel.app' }
      });
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    } finally {
      server.close();
    }
  });

  it('H-10: POST /api/v1/upload rejects STUDENT role with 403 and rejects data:text/html URIs for staff', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const studentRes = await fetch(`${baseUrl}/api/v1/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${signRoleToken('STUDENT')}`
        },
        body: JSON.stringify({ file: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==' })
      });
      assert.equal(studentRes.status, 403);

      const adminHtmlRes = await fetch(`${baseUrl}/api/v1/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${signRoleToken('ADMIN')}`
        },
        body: JSON.stringify({ file: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==' })
      });
      assert.equal(adminHtmlRes.status, 400);
    } finally {
      server.close();
    }
  });

  it('H-11: aiFormatController rejects path traversal / SSRF in model parameter', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const res = await fetch(`${baseUrl}/api/v1/dpp-pyq/ai-format-math`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${signRoleToken('TEACHER')}`
        },
        body: JSON.stringify({
          statement: 'Find x',
          model: '../../evil?foo=bar#'
        })
      });
      assert.equal(res.status, 400);
    } finally {
      server.close();
    }
  });

  it('M-09: /api/v1/math-import/validate and /normalize require authentication', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    try {
      const r1 = await fetch(`${baseUrl}/api/v1/math-import/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statement: 'x^2' })
      });
      assert.equal(r1.status, 401);

      const r2 = await fetch(`${baseUrl}/api/v1/math-import/normalize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'x^2' })
      });
      assert.equal(r2.status, 401);
    } finally {
      server.close();
    }
  });

  it('H-16, M-14, M-15, M-16, L-06, L-07: Email TLS, Pandoc execFile, FFmpeg protocol_whitelist, Models & Backup script', () => {
    const emailSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'services', 'emailService.ts'), 'utf8');
    assert.equal(emailSrc.includes('rejectUnauthorized: false'), false);
    assert.match(emailSrc, /rejectUnauthorized:\s*true/);
    assert.match(emailSrc, /escapeEmailHtml/);

    const pandocSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'services', 'mathImport', 'pandocExtractor.ts'), 'utf8');
    assert.match(pandocSrc, /execFileAsync/);
    assert.match(pandocSrc, /timeout:\s*30000/);

    const ffmpegSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'services', 'videoTranscodeService.ts'), 'utf8');
    assert.match(ffmpegSrc, /-protocol_whitelist/);

    const backupSrc = fs.readFileSync(path.resolve(process.cwd(), 'scripts', 'backup-mongodb.js'), 'utf8');
    assert.equal(backupSrc.includes('as Record<string, number>'), false);

    assert.equal((Order.schema.path('signature') as any).options.select, false);
    assert.equal((WebhookEvent.schema.path('payload') as any).options.select, false);
    assert.equal((Video.schema.path('rawFilePath') as any).options.select, false);
    assert.equal((Video.schema.path('hlsDirectory') as any).options.select, false);

    const pag = getPagination(2.9, 15.7);
    assert.equal(pag.page, 2);
    assert.equal(pag.limit, 15);
  });
});
