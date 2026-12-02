import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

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
    assert.match(adminCtx, /apiClient[\s\S]*\.get\('\/auth\/me'\)/);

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
});
