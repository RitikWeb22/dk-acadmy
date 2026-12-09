import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dk_test_non_destructive';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ai_sec_test_jwt_secret_minimum_32_characters_long_12345';
process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret_dummy';
process.env.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || 'rzp_webhook_secret_dummy';

const { app } = await import('../src/app.js');
const { formatMathWithAi } = await import('../src/controllers/aiFormatController.js');
const { repairMathWithGemini } = await import('../src/services/mathImport/geminiRepairService.js');
const { signAccessToken } = await import('../src/utils/jwt.js');

const startEphemeralServer = async () => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
};

const signRoleToken = (role: string, id = 'ai_test_user') =>
  signAccessToken(id, role, 0);

const makeMockRes = () => {
  const out = { statusCode: 200, body: null as any };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    }
  };
  return { res, out };
};

describe('AI Security, Prompt Injection & Structured Output Regression Suite', () => {
  it('Independent authorization: AI endpoints reject unauthenticated (401) and STUDENT (403) callers', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    const studentToken = signRoleToken('STUDENT');
    const teacherToken = signRoleToken('TEACHER');
    try {
      const endpoints = [
        { method: 'POST', path: '/api/v1/dpp-pyq/ai-format-math', body: { statement: 'x^2' } },
        { method: 'POST', path: '/api/v1/test-series/ai-format-math', body: { statement: 'x^2' } },
        { method: 'POST', path: '/api/v1/math-import/ai-repair', body: { statement: 'x^2' } },
        { method: 'POST', path: '/api/v1/math-import/ocr', body: { imageBase64: 'abc' } }
      ];

      for (const ep of endpoints) {
        const rUnauth = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(ep.body)
        });
        assert.equal(rUnauth.status, 401, `Expected 401 on ${ep.path}`);

        const rStd = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studentToken}` },
          body: JSON.stringify(ep.body)
        });
        assert.equal(rStd.status, 403, `Expected 403 for STUDENT on ${ep.path}`);
      }

      // TEACHER cannot access admin-only gemini-config
      const rTeacherCfg = await fetch(`${baseUrl}/api/v1/system/gemini-config`, {
        headers: { Authorization: `Bearer ${teacherToken}` }
      });
      assert.equal(rTeacherCfg.status, 403);
    } finally {
      server.close();
    }
  });

  it('Least-privilege model allowlist & input size limits reject unauthorized models and oversized prompts', async () => {
    const { server, baseUrl } = await startEphemeralServer();
    const teacherToken = signRoleToken('TEACHER');
    try {
      // Disallowed model
      const rModel = await fetch(`${baseUrl}/api/v1/dpp-pyq/ai-format-math`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${teacherToken}` },
        body: JSON.stringify({ statement: 'Find x', model: 'gemini-unauthorized-model' })
      });
      assert.equal(rModel.status, 400);

      // Oversized statement (> 32KB)
      const rSize = await fetch(`${baseUrl}/api/v1/dpp-pyq/ai-format-math`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${teacherToken}` },
        body: JSON.stringify({ statement: 'a'.repeat(33000) })
      });
      assert.equal(rSize.status, 413);

      // Too many options (> 20)
      const rOpts = await fetch(`${baseUrl}/api/v1/dpp-pyq/ai-format-math`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${teacherToken}` },
        body: JSON.stringify({
          statement: 'Find x',
          options: Array.from({ length: 21 }, (_, i) => ({ key: String(i), text: '1' }))
        })
      });
      assert.equal(rOpts.status, 400);
    } finally {
      server.close();
    }
  });

  it('Prompt injection isolation & structured output validation: separates systemInstruction, strips XSS, and falls back on invalid schema', async () => {
    const aiCtrlSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'controllers', 'aiFormatController.ts'), 'utf8');
    assert.match(aiCtrlSrc, /systemInstruction:/);
    assert.match(aiCtrlSrc, /<untrusted_examination_data>/);
    assert.match(aiCtrlSrc, /GeminiFormatOutputSchema\.safeParse/);

    const repairSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'services', 'mathImport', 'geminiRepairService.ts'),
      'utf8'
    );
    assert.match(repairSrc, /systemInstruction:/);
    assert.match(repairSrc, /<untrusted_question_data>/);
    assert.match(repairSrc, /GeminiRepairOutputSchema\.safeParse/);

    const origFetch = globalThis.fetch;
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSyTestDummyKeyForUnitTestOnly1234567890';

    try {
      // 1. Mock Gemini returning injected XSS/script in correctedQuestion -> stripped before returning
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      correctedQuestion: 'Solve $x^2=4$<script>alert(1)</script>',
                      correctedOptions: [{ key: 'A', text: '2' }],
                      confidence: 0.95
                    })
                  }
                ]
              }
            }
          ]
        })
      })) as any;

      const { res: r1, out: o1 } = makeMockRes();
      await formatMathWithAi(
        { body: { statement: 'Solve x^2=4', model: 'gemini-2.5-flash' } } as any,
        r1
      );
      assert.equal(o1.statusCode, 200);
      assert.equal(o1.body.data.statement.includes('<script>'), false);

      // 2. Mock Gemini returning out-of-bounds schema (confidence: 999) in repairMathWithGemini -> falls back safely
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      statement: 'HACKED',
                      confidence: 999
                    })
                  }
                ]
              }
            }
          ]
        })
      })) as any;

      const repairOut = await repairMathWithGemini({ statement: 'Find x' });
      assert.equal(repairOut.modelUsed, 'offline-deterministic');
      assert.notEqual(repairOut.repairedStatement, 'HACKED');
    } finally {
      globalThis.fetch = origFetch;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });
});
