import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';

import { app } from '../src/app.js';
import { sanitizeInputs } from '../src/middlewares/securityMiddleware.js';
import { updateGeminiConfig, getGeminiConfig } from '../src/controllers/aiFormatController.js';
import { lmsVideoController } from '../src/controllers/lmsVideoController.js';
import { verifyPayment } from '../src/controllers/paymentController.js';
import { startServer, shutdown } from '../src/server.js';
import { setShuttingDown } from '../src/config/db.js';
import { razorpayInstance } from '../src/config/razorpay.js';
import { Order } from '../src/models/Order.js';
import { Course } from '../src/models/Course.js';
import { TestSeries } from '../src/models/TestSeries.js';

function makeMockRes() {
  const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    },
    sendStatus(code: number) {
      out.statusCode = code;
      return res;
    }
  };
  return { res, out };
}

describe('Phase 1 Production Security & Reliability Regression Suite', () => {
  it('Express 5 req.query NoSQL sanitization strips $operators, dot keys, and __proto__ across middleware boundary', async () => {
    // Express 5 defines `req.query` as an uncached getter; this app with extended query parser
    // verifies `sanitizeInputs` shadows `req.query` cleanly so route handlers cannot see injected operators.
    const testApp = express();
    testApp.set('query parser', 'extended');
    testApp.use(sanitizeInputs);
    testApp.get('/probe', (req, res) => {
      res.status(200).json({
        query: req.query,
        hasProtoOwn: Object.prototype.hasOwnProperty.call(req.query, '__proto__')
      });
    });

    const srv = await new Promise<http.Server>((resolve) => {
      const s = testApp.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = srv.address() as any;
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const res = await fetch(
        `${baseUrl}/probe?status[$ne]=Draft&price[$gt]=0&title[$regex]=.*&user.role=admin&__proto__[isAdmin]=true&examType=JEE%20Main`
      );
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;

      assert.equal(data.query.examType, 'JEE Main');
      assert.equal(data.query['user.role'], undefined);
      assert.equal(data.hasProtoOwn, false);
      assert.deepEqual(data.query.status, {});
      assert.deepEqual(data.query.price, {});
      assert.deepEqual(data.query.title, {});
      assert.equal(({} as any).isAdmin, undefined);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('Valid existing public GET query parameters remain intact on TestSeries & Course routes with main app', async () => {
    const origFind = (TestSeries as any).find;
    const origCount = (TestSeries as any).countDocuments;
    let capturedFilter: Record<string, any> | null = null;

    (TestSeries as any).find = (filter: any) => {
      capturedFilter = filter;
      const chain: any = {
        select() { return chain; },
        sort() { return chain; },
        skip() { return chain; },
        limit() { return chain; },
        lean() { return chain; },
        maxTimeMS() { return chain; },
        then(resolve: any, reject: any) {
          return Promise.resolve([]).then(resolve, reject);
        }
      };
      return chain;
    };
    (TestSeries as any).countDocuments = async () => 0;

    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = srv.address() as any;
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Valid query parameters must work cleanly
      const validRes = await fetch(
        `${baseUrl}/api/v1/test-series?examType=JEE%20Main&format=Mock&status=Live&search=Physics&page=1&limit=10`
      );
      assert.equal(validRes.status, 200);
      assert.ok(capturedFilter, 'TestSeries.find should receive parsed filter');
      assert.equal((capturedFilter as any).format, 'Mock');

      // Injected top-level operator or dot-notation query param must be stripped
      const injectedRes = await fetch(`${baseUrl}/api/v1/test-series?$where=sleep(5000)&user.role=ADMIN&status=Live`);
      assert.equal(injectedRes.status, 200);
      assert.equal((capturedFilter as any).$where, undefined);
      assert.equal((capturedFilter as any)['user.role'], undefined);
      assert.equal((capturedFilter as any).status, 'Live');
    } finally {
      (TestSeries as any).find = origFind;
      (TestSeries as any).countDocuments = origCount;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('aiFormatController.updateGeminiConfig never mutates backend/.env on disk', async () => {
    const envPath = path.resolve(process.cwd(), '.env');
    const hadEnv = fs.existsSync(envPath);
    const originalEnvHash = hadEnv
      ? crypto.createHash('sha256').update(fs.readFileSync(envPath)).digest('hex')
      : null;

    const prevKey = process.env.GEMINI_API_KEY;
    const prevModel = process.env.GEMINI_MODEL;

    try {
      // Reject unsupported model identifier
      const badModel = makeMockRes();
      await updateGeminiConfig(
        { body: { model: 'malicious-model-name' } } as any,
        badModel.res
      );
      assert.equal(badModel.out.statusCode, 400);

      // Update valid model & key in memory (should never write to `.env`)
      const good = makeMockRes();
      await updateGeminiConfig(
        { body: { model: 'gemini-2.5-flash', apiKey: 'AIzaSyPhase1UnitTestDummyKey123456' } } as any,
        good.res
      );
      assert.equal(good.out.statusCode, 200);
      assert.equal(good.out.body.success, true);
      assert.equal(good.out.body.model, 'gemini-2.5-flash');

      const statusRes = makeMockRes();
      await getGeminiConfig({} as any, statusRes.res);
      assert.equal(statusRes.out.statusCode, 200);
      assert.equal(statusRes.out.body.model, 'gemini-2.5-flash');

      if (hadEnv) {
        const afterHash = crypto.createHash('sha256').update(fs.readFileSync(envPath)).digest('hex');
        assert.equal(afterHash, originalEnvHash, 'backend/.env must remain byte-for-byte untouched');
      }
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
      if (prevModel === undefined) delete process.env.GEMINI_MODEL;
      else process.env.GEMINI_MODEL = prevModel;
    }
  });

  it('lmsVideoController.uploadChunk enforces Zod validation on parameters, metadataStr, and extensions', async () => {
    const makeTmpChunkFile = () => {
      const f = path.join(os.tmpdir(), `dk-test-chunk-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`);
      fs.writeFileSync(f, Buffer.from('test-video-chunk-bytes'));
      return f;
    };

    const validUploadId = `test_chunk_${Date.now()}`;
    const tempChunkDir = path.resolve(process.cwd(), 'storage', 'private', 'chunks', validUploadId);

    try {
      // 1. Rejects path-traversal uploadId and cleans up uploaded temp file
      const tmp1 = makeTmpChunkFile();
      const r1 = makeMockRes();
      await lmsVideoController.uploadChunk(
        {
          file: { path: tmp1 },
          body: {
            uploadId: '../escape',
            chunkIndex: '0',
            totalChunks: '2',
            metadataStr: JSON.stringify({ courseId: 'course_1' })
          }
        } as any,
        r1.res
      );
      assert.equal(r1.out.statusCode, 400);
      assert.equal(fs.existsSync(tmp1), false, 'Temp chunk file must be unlinked on validation error');

      // 2. Rejects chunkIndex >= totalChunks
      const tmp2 = makeTmpChunkFile();
      const r2 = makeMockRes();
      await lmsVideoController.uploadChunk(
        {
          file: { path: tmp2 },
          body: {
            uploadId: validUploadId,
            chunkIndex: '3',
            totalChunks: '2',
            metadataStr: JSON.stringify({ courseId: 'course_1' })
          }
        } as any,
        r2.res
      );
      assert.equal(r2.out.statusCode, 400);
      assert.equal(fs.existsSync(tmp2), false);

      // 3. Rejects malformed JSON or missing courseId in metadataStr
      const tmp3 = makeTmpChunkFile();
      const r3 = makeMockRes();
      await lmsVideoController.uploadChunk(
        {
          file: { path: tmp3 },
          body: {
            uploadId: validUploadId,
            chunkIndex: '0',
            totalChunks: '2',
            metadataStr: '{not-valid-json'
          }
        } as any,
        r3.res
      );
      assert.equal(r3.out.statusCode, 400);
      assert.equal(fs.existsSync(tmp3), false);

      const tmp4 = makeTmpChunkFile();
      const r4 = makeMockRes();
      await lmsVideoController.uploadChunk(
        {
          file: { path: tmp4 },
          body: {
            uploadId: validUploadId,
            chunkIndex: '0',
            totalChunks: '2',
            metadataStr: JSON.stringify({ title: 'Only Title No CourseId' })
          }
        } as any,
        r4.res
      );
      assert.equal(r4.out.statusCode, 400);
      assert.equal(fs.existsSync(tmp4), false);

      // 4. Rejects unsupported file extension (.exe)
      const tmp5 = makeTmpChunkFile();
      const r5 = makeMockRes();
      await lmsVideoController.uploadChunk(
        {
          file: { path: tmp5 },
          body: {
            uploadId: validUploadId,
            chunkIndex: '0',
            totalChunks: '2',
            originalName: 'payload.exe',
            metadataStr: JSON.stringify({ courseId: 'course_1', title: 'Legit Title' })
          }
        } as any,
        r5.res
      );
      assert.equal(r5.out.statusCode, 400);
      assert.equal(fs.existsSync(tmp5), false);

      // 5. Accepts valid chunk 0 of 2
      const tmp6 = makeTmpChunkFile();
      const r6 = makeMockRes();
      await lmsVideoController.uploadChunk(
        {
          file: { path: tmp6 },
          body: {
            uploadId: validUploadId,
            chunkIndex: '0',
            totalChunks: '2',
            originalName: 'lecture-1.mp4',
            metadataStr: JSON.stringify({ courseId: 'course_1', title: 'Electrostatics Lecture 1' })
          }
        } as any,
        r6.res
      );
      assert.equal(r6.out.statusCode, 200);
      assert.equal(r6.out.body.success, true);
      assert.equal(r6.out.body.completed, false);
      assert.equal(r6.out.body.chunkReceived, 0);
    } finally {
      if (fs.existsSync(tempChunkDir)) {
        fs.rmSync(tempChunkDir, { recursive: true, force: true });
      }
    }
  });

  it('Payment verification aborts MongoDB transaction cleanly when downstream fulfillment fails', async () => {
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origStartSession = mongoose.startSession;
    const origOrderFindOne = Order.findOne;
    const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
    const origCourseFindOneAndUpdate = Course.findOneAndUpdate;
    const origPaymentsFetch = razorpayInstance.payments.fetch;

    const txEvents: string[] = [];
    let inTx = false;

    const mockSession: any = {
      startTransaction() {
        inTx = true;
        txEvents.push('startTransaction');
      },
      async commitTransaction() {
        inTx = false;
        txEvents.push('commitTransaction');
      },
      async abortTransaction() {
        inTx = false;
        txEvents.push('abortTransaction');
      },
      inTransaction() {
        return inTx;
      },
      async endSession() {
        txEvents.push('endSession');
      }
    };

    const orderId = 'order_tx_rollback_1';
    const paymentId = 'pay_tx_rollback_1';
    const sig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    let receivedSessionInOrder = false;

    try {
      Object.defineProperty(mongoose.connection, 'readyState', {
        configurable: true,
        get: () => 1
      });
      (mongoose as any).startSession = async () => mockSession;

      (razorpayInstance.payments as any).fetch = async () => ({
        id: paymentId,
        order_id: orderId,
        status: 'captured',
        amount: 500000,
        currency: 'INR'
      });

      (Order as any).findOne = async () => ({
        orderId,
        userId: '507f1f77bcf86cd799439011',
        courseId: 'course-tx-fail',
        amount: 5000,
        currency: 'INR',
        status: 'PENDING'
      });

      (Order as any).findOneAndUpdate = async (_filter: any, _update: any, opts: any) => {
        receivedSessionInOrder = opts?.session === mockSession;
        return {
          orderId,
          paymentId,
          userId: '507f1f77bcf86cd799439011',
          courseId: 'course-tx-fail',
          amount: 5000,
          currency: 'INR',
          status: 'SUCCESS'
        };
      };

      // Simulate downstream failure updating Course enrolmentCount
      (Course as any).findOneAndUpdate = async () => {
        throw new Error('Simulated DB write failure during course enrollment increment');
      };

      const studentMock = {
        _id: '507f1f77bcf86cd799439011',
        role: 'STUDENT',
        name: 'Test Student',
        email: 'student@example.com',
        enrolledCourses: [] as string[],
        save: async () => {}
      };

      const { res, out } = makeMockRes();
      await verifyPayment(
        {
          user: studentMock,
          body: {
            razorpay_order_id: orderId,
            razorpay_payment_id: paymentId,
            razorpay_signature: sig,
            courseId: 'course-tx-fail'
          }
        } as any,
        res
      );

      assert.equal(out.statusCode, 500);
      assert.equal(receivedSessionInOrder, true, 'Order transition must execute within transaction session');
      assert.ok(txEvents.includes('startTransaction'));
      assert.ok(txEvents.includes('abortTransaction'), 'Transaction must abort when downstream Course write fails');
      assert.equal(txEvents.includes('commitTransaction'), false, 'Transaction must NOT commit on partial failure');
      assert.ok(txEvents.includes('endSession'), 'Session must always be closed');
    } finally {
      if (origReadyDesc) {
        Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      }
      (mongoose as any).startSession = origStartSession;
      (Order as any).findOne = origOrderFindOne;
      (Order as any).findOneAndUpdate = origOrderFindOneAndUpdate;
      (Course as any).findOneAndUpdate = origCourseFindOneAndUpdate;
      (razorpayInstance.payments as any).fetch = origPaymentsFetch;
    }
  });

  it('startServer fails closed when MongoDB is unavailable during startup and refuses HTTP listening', async () => {
    const dummyServer = http.createServer(app);
    let listened = false;
    let readyFired = false;
    const origListen = dummyServer.listen.bind(dummyServer);
    dummyServer.listen = ((...args: any[]) => {
      listened = true;
      return origListen(...args);
    }) as any;

    await assert.rejects(
      async () => {
        await startServer({
          port: 0,
          host: '127.0.0.1',
          httpServer: dummyServer,
          initRedisFn: async () => null,
          connectDb: async () => {
            throw new Error('ECONNREFUSED MongoDB unreachable at boot');
          },
          seedDb: async () => {},
          initSocketFn: () => ({} as any),
          onReady: () => {
            readyFired = true;
          }
        });
      },
      /ECONNREFUSED MongoDB unreachable at boot/
    );

    assert.equal(listened, false, 'HTTP server must NOT start listening if MongoDB initialization fails');
    assert.equal(dummyServer.listening, false);
    assert.equal(readyFired, false, 'PM2 ready signal must NOT fire before DB connects');
  });

  it('Graceful shutdown marks /health/readiness as 503 shutting_down and drains HTTP, sockets, transcoding, DB, and Redis', async () => {
    const testServer = http.createServer(app);
    const events: string[] = [];

    try {
      await startServer({
        port: 0,
        host: '127.0.0.1',
        httpServer: testServer,
        initRedisFn: async () => {
          events.push('initRedis');
          return null;
        },
        connectDb: async () => {
          events.push('connectDb');
          return true;
        },
        seedDb: async () => {
          events.push('seedDb');
        },
        initSocketFn: () => {
          events.push('initSocket');
          return {} as any;
        },
        onReady: () => {
          events.push('onReady');
        }
      });

      assert.deepEqual(events.slice(0, 5), ['initRedis', 'connectDb', 'seedDb', 'initSocket', 'onReady']);
      assert.equal(testServer.listening, true);

      const addr = testServer.address() as any;
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Initiate graceful shutdown in background (without killing test runner process)
      let transcodingStopped = false;
      let socketsClosed = false;
      let dbDisconnected = false;
      let redisDisconnected = false;

      const shutdownPromise = shutdown('SIGTERM', 0, {
        exitProcess: false,
        httpServer: testServer,
        stopTranscodingFn: () => {
          transcodingStopped = true;
        },
        closeSocketFn: async () => {
          socketsClosed = true;
          // Probe readiness while closeSocketFn yields a tick during shutdown
          const probe = await fetch(`${baseUrl}/api/v1/health/readiness`).catch(() => null);
          if (probe) {
            assert.equal(probe.status, 503);
            const body = (await probe.json()) as any;
            assert.equal(body.status, 'shutting_down');
          }
        },
        disconnectDbFn: async () => {
          dbDisconnected = true;
        },
        disconnectRedisFn: async () => {
          redisDisconnected = true;
        }
      });

      await shutdownPromise;

      assert.equal(testServer.listening, false);
      assert.equal(transcodingStopped, true);
      assert.equal(socketsClosed, true);
      assert.equal(dbDisconnected, true);
      assert.equal(redisDisconnected, true);
    } finally {
      setShuttingDown(false);
      if (testServer.listening) {
        await new Promise<void>((resolve) => testServer.close(() => resolve()));
      }
    }
  });
});
