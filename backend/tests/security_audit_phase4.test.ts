import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase4_test_jwt_secret_minimum_32_characters_long_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { app } = await import('../src/app.js');
const { injectMetaIntoHtml } = await import('../src/utils/seoRenderer.js');

const FRONTEND_SRC = path.resolve(process.cwd(), '..', 'frontend', 'src');

describe('Phase 4 Security Hardening — Frontend XSS, Storage, Auth & Export Safety', () => {
  it('C-11: Printable syllabus modals HTML-escape all dynamic fields before document.write()', () => {
    const courseModal = fs.readFileSync(
      path.join(FRONTEND_SRC, 'components', 'courses', 'CourseSyllabusModal', 'CourseSyllabusModal.tsx'),
      'utf8'
    );
    assert.match(courseModal, /\$\{esc\(course\.title\)\}/);
    assert.match(courseModal, /\$\{esc\(m\.title\)\}/);

    const testModal = fs.readFileSync(
      path.join(FRONTEND_SRC, 'components', 'testSeries', 'SyllabusModal', 'SyllabusModal.tsx'),
      'utf8'
    );
    assert.match(testModal, /\$\{esc\(test\.title\)\}/);
    assert.match(testModal, /\$\{esc\(t\)\}/);
  });

  it('C-12 & C-13: AuthContext and adminService remove plaintext password localStorage writes and fallback login', () => {
    const authCtx = fs.readFileSync(path.join(FRONTEND_SRC, 'context', 'AuthContext.tsx'), 'utf8');
    assert.equal(authCtx.includes('matched.passwordHash = newPassword'), false);
    assert.equal(authCtx.includes('Fallback seamlessly to local accounts'), false);
    assert.match(authCtx, /apiClient\.put\('\/auth\/profile'/);

    const adminSvc = fs.readFileSync(path.join(FRONTEND_SRC, 'services', 'adminService.ts'), 'utf8');
    assert.equal(adminSvc.includes('passwordHash: newPassword'), false);
    assert.equal(adminSvc.includes("passwordHash: data.password || 'password123'"), false);
    assert.equal(adminSvc.includes('target.passwordHash = newPassword'), false);
  });

  it('H-15: AdminAuthContext verifies session with /auth/me and apiClient sends credentials: include', () => {
    const adminCtx = fs.readFileSync(path.join(FRONTEND_SRC, 'context', 'AdminAuthContext.tsx'), 'utf8');
    assert.match(adminCtx, /apiClient[\s\S]*\.get\('\/auth\/me'/);

    const apiClientSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'services', 'apiClient.ts'), 'utf8');
    assert.match(apiClientSrc, /credentials:\s*'include'/);
  });

  it('M-12, M-13, L-09: CSV formula injection neutralized, DynamicCustomPage URLs validated, window.open uses noopener', () => {
    const exportSrc = fs.readFileSync(path.join(FRONTEND_SRC, 'utils', 'exportUtils.ts'), 'utf8');
    assert.match(exportSrc, /\/\^\[=\+\\-@\\t\\r\]\//);

    const dynPage = fs.readFileSync(path.join(FRONTEND_SRC, 'pages', 'DynamicPage', 'DynamicCustomPage.tsx'), 'utf8');
    assert.match(dynPage, /sandbox="allow-scripts allow-same-origin allow-presentation"/);

    const contactWs = fs.readFileSync(
      path.join(FRONTEND_SRC, 'components', 'admin', 'ContactManagement', 'ContactManagementWorkspace.tsx'),
      'utf8'
    );
    assert.match(contactWs, /wa\.me\/91\$\{cleanNum\}\?text=\$\{text\}`, '_blank', 'noopener,noreferrer'/);
  });

  it('XSS & CSP Hardening: seoRenderer escapes JSON-LD </script>, KaTeX trust:false, opener=null, and restrictive CSP headers', async () => {
    // 1. JSON-LD </script> breakout prevention in seoRenderer
    const baseHtml = '<html><head><title>x</title><meta name="description" content="" /><meta name="robots" content="" /><link rel="canonical" href="" /><meta property="og:type" content="" /><meta property="og:url" content="" /><meta property="og:title" content="" /><meta property="og:description" content="" /><meta property="og:image" content="" /><meta name="twitter:title" content="" /><meta name="twitter:description" content="" /><meta name="twitter:image" content="" /></head><body></body></html>';
    const rendered = injectMetaIntoHtml(baseHtml, {
      title: 'Test </title><script>alert(1)</script>',
      description: 'Desc "><script>alert(2)</script>',
      canonical: 'https://dkacademyjee.com/courses',
      image: 'https://dkacademyjee.com/img.png',
      type: 'website',
      robots: 'index, follow',
      jsonLd: { name: '</script><script>alert(3)</script>' }
    });
    assert.equal(rendered.includes('</script><script>'), false);
    assert.match(rendered, /\\u003c\/script\\u003e/);

    // 2. KaTeX trust:false & printWindow.opener = null
    const mathSrc = fs.readFileSync(
      path.join(FRONTEND_SRC, 'components', 'ui', 'MathEngine', 'MathRenderer.tsx'),
      'utf8'
    );
    assert.match(mathSrc, /trust:\s*false/);
    assert.match(exportSrcForCheck(), /printWindow\.opener\s*=\s*null/);

    function exportSrcForCheck() {
      return fs.readFileSync(path.join(FRONTEND_SRC, 'utils', 'exportUtils.ts'), 'utf8');
    }

    // 3. Restrictive Content-Security-Policy header
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/health`);
      const csp = res.headers.get('content-security-policy') || '';
      assert.equal(csp.includes("'unsafe-eval'"), false);
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /form-action 'self'/);
      assert.match(csp, /script-src-attr 'none'/);
    } finally {
      server.close();
    }
  });
});
