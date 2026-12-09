import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'upload_sec_test_jwt_secret_minimum_32_chars_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { app } = await import('../src/app.js');
const { verifyMagicBytesBuffer, scanBufferForMaliciousContent } = await import('../src/utils/fileValidation.js');
const { signAccessToken } = await import('../src/utils/jwt.js');

const startEphemeralServer = async () => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
};

const signRoleToken = (role: string, id = 'upload_test_user') =>
  signAccessToken(id, role, 0);

describe('File Upload & Download Security Regression Suite', () => {
  it('Access control: upload, delete, and bulk-docx reject unauthenticated (401) and STUDENT (403)', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    const studentToken = signRoleToken('STUDENT');
    try {
      for (const ep of ['/api/v1/upload', '/api/v1/upload/delete', '/api/v1/math-import/bulk-docx']) {
        const r1 = await fetch(`${baseUrl}${ep}`, { method: 'POST' });
        assert.equal(r1.status, 401, `Expected 401 on ${ep}`);

        const r2 = await fetch(`${baseUrl}${ep}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${studentToken}` }
        });
        assert.equal(r2.status, 403, `Expected 403 for STUDENT on ${ep}`);
      }
    } finally {
      server.close();
    }
  });

  it('Magic-byte & active-content scanning: rejects spoofed PDFs, JS-embedded PDFs, macro DOCX, and SVG uploads', async () => {
    // 1. Unit checks on fileValidation helpers
    assert.equal(verifyMagicBytesBuffer(Buffer.from('<html><script>alert(1)</script></html>'), 'pdf'), false);
    assert.equal(verifyMagicBytesBuffer(Buffer.from('%PDF-1.4\n'), 'pdf'), true);

    const jsPdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj');
    assert.equal(scanBufferForMaliciousContent(jsPdfBuf, 'pdf').safe, false);

    const macroDocxBuf = Buffer.from('PK\x03\x04...word/vbaProject.bin...');
    assert.equal(scanBufferForMaliciousContent(macroDocxBuf, 'docx').safe, false);

    // 2. HTTP endpoint checks on POST /api/v1/upload
    const { server, baseUrl } = await startEphemeralServer();
    const adminToken = signRoleToken('ADMIN');
    try {
      // Spoofed PDF containing HTML
      const rSpoof = await fetch(`${baseUrl}/api/v1/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          file: `data:application/pdf;base64,${Buffer.from('<html><script>alert(1)</script></html>').toString('base64')}`
        })
      });
      assert.equal(rSpoof.status, 400);

      // PDF with /JavaScript /OpenAction
      const rJsPdf = await fetch(`${baseUrl}/api/v1/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          file: `data:application/pdf;base64,${jsPdfBuf.toString('base64')}`
        })
      });
      assert.equal(rJsPdf.status, 400);

      // SVG data URI blocked
      const rSvg = await fetch(`${baseUrl}/api/v1/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          file: `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"></svg>').toString('base64')}`
        })
      });
      assert.equal(rSvg.status, 400);
    } finally {
      server.close();
    }
  });

  it('Download safety, path traversal, SSRF & non-executable /uploads headers', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    const adminToken = signRoleToken('ADMIN');
    try {
      // 1. Disallowed extension on /upload/file/:filename -> 403
      const rHtml = await fetch(`${baseUrl}/api/v1/upload/file/malicious.html`);
      assert.equal(rHtml.status, 403);

      const rSvg = await fetch(`${baseUrl}/api/v1/upload/file/xss.svg`);
      assert.equal(rSvg.status, 403);

      // 2. Path traversal on /upload/delete -> 400
      const rDel = await fetch(`${baseUrl}/api/v1/upload/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ publicId: '../../etc/passwd', storage: 'local' })
      });
      assert.equal(rDel.status, 400);

      // 3. SSRF on /upload/view-pdf -> 400
      const rSsrf = await fetch(`${baseUrl}/api/v1/upload/view-pdf?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data')}`);
      assert.equal(rSsrf.status, 400);

      // 4. Non-executable headers on /uploads/*
      const rUploads = await fetch(`${baseUrl}/uploads/nonexistent.pdf`);
      assert.equal(rUploads.headers.get('x-content-type-options'), 'nosniff');
      assert.match(rUploads.headers.get('content-security-policy') || '', /default-src 'none'; sandbox/);
    } finally {
      server.close();
    }
  });
});
