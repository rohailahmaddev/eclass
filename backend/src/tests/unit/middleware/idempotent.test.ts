import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks (hoisted so they exist before the middleware module is imported)
// ---------------------------------------------------------------------------
const mocks = vi.hoisted(() => {
  class PrismaClientKnownRequestError extends Error {
    code: string;
    constructor(message: string, opts: { code: string }) {
      super(message);
      this.code = opts.code;
    }
  }
  return {
    PrismaClientKnownRequestError,
    DbNull: Symbol('DbNull'),
    JsonNull: Symbol('JsonNull'),
    prisma: {
      idempotencyKey: {
        create: vi.fn(),
        findUnique: vi.fn(),
        updateMany: vi.fn(),
        deleteMany: vi.fn(),
      },
    },
  };
});

vi.mock('../../../db/prisma.js', () => ({ prisma: mocks.prisma }));
vi.mock('../../../generated/prisma/client.js', () => ({
  Prisma: {
    PrismaClientKnownRequestError: mocks.PrismaClientKnownRequestError,
    DbNull: mocks.DbNull,
    JsonNull: mocks.JsonNull,
  },
}));

import { idempotent } from '../../../middlewares/idempotency.middleware.js';

const db = mocks.prisma.idempotencyKey;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const NOW = new Date('2026-12-01T12:00:00.000Z');
const VALID_KEY = '123e4567-e89b-12d3-a456-426614174000';
const USER_ID = 'user-1';
const TTL_MS = 24 * 60 * 60 * 1000;
const LOCK_TIMEOUT_MS = 30_000;

interface ReqOpts {
  key?: string | undefined;
  user?: { id: string } | undefined;
  method?: string;
  baseUrl?: string;
  path?: string;
  query?: Record<string, unknown>;
  body?: unknown;
}

function mockReq(opts: ReqOpts = {}) {
  const has = (k: keyof ReqOpts) => Object.prototype.hasOwnProperty.call(opts, k);
  const key = has('key') ? opts.key : VALID_KEY;
  return {
    method: opts.method ?? 'POST',
    baseUrl: opts.baseUrl ?? '/api/v1/orders',
    path: opts.path ?? '/',
    query: opts.query ?? {},
    body: has('body') ? opts.body : { amount: 10 },
    user: has('user') ? opts.user : { id: USER_ID },
    header: vi.fn((name: string) =>
      name.toLowerCase() === 'idempotency-key' ? key : undefined,
    ),
  } as any;
}

function mockRes() {
  const emitter = new EventEmitter();
  const res: any = emitter;
  res.statusCode = 200;
  res.status = vi.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = vi.fn((body: unknown) => res);
  res.setHeader = vi.fn();
  return res;
}

/** Lets fire-and-forget promises (the `finish` persistence) settle. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Existing row whose hash matches the request that created the claim attempt. */
function mockExistingRow(overrides: Record<string, unknown> = {}) {
  db.findUnique.mockImplementation(async () => ({
    id: 'row-1',
    key: VALID_KEY,
    userId: USER_ID,
    status: 'IN_PROGRESS',
    requestHash: db.create.mock.calls[0][0].data.requestHash,
    lockedAt: NOW,
    expiresAt: new Date(NOW.getTime() + TTL_MS),
    responseCode: null,
    responseBody: null,
    ...overrides,
  }));
}

function uniqueViolation() {
  return new mocks.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002' });
}

async function run(middleware: ReturnType<typeof idempotent>, req: any, res: any, next = vi.fn()) {
  await middleware(req, res, next);
  return next;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('idempotent middleware', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    db.create.mockResolvedValue({ id: 'row-1' });
    db.updateMany.mockResolvedValue({ count: 1 });
    db.deleteMany.mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ------------------------------------------------------------------ header
  describe('Idempotency-Key header validation', () => {
    it('returns 400 when the header is missing and required (default)', async () => {
      const res = mockRes();
      const next = await run(idempotent(), mockReq({ key: undefined }), res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: { code: 'IDEMPOTENCY_KEY_MISSING', message: 'Idempotency-Key header is required' },
      });
      expect(next).not.toHaveBeenCalled();
      expect(db.create).not.toHaveBeenCalled();
    });

    it('calls next() without touching the DB when the header is missing and required=false', async () => {
      const res = mockRes();
      const next = await run(idempotent({ required: false }), mockReq({ key: undefined }), res);

      expect(next).toHaveBeenCalledWith();
      expect(res.status).not.toHaveBeenCalled();
      expect(db.create).not.toHaveBeenCalled();
    });

    it.each([
      ['too short', 'abc123'],
      ['too long', 'a'.repeat(129)],
      ['illegal characters', 'invalid key with spaces!!'],
      ['slashes', 'abcdefghijklmnop/qrstuvwxyz'],
    ])('returns 400 when the key is invalid (%s)', async (_label, badKey) => {
      const res = mockRes();
      const next = await run(idempotent(), mockReq({ key: badKey }), res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_INVALID' }),
      });
      expect(next).not.toHaveBeenCalled();
    });

    it.each([
      ['16 chars (min)', 'a'.repeat(16)],
      ['128 chars (max)', 'a'.repeat(128)],
      ['UUID', VALID_KEY],
      ['underscores and dashes', 'abc_def-ghi_jkl-mno'],
    ])('accepts a valid key (%s)', async (_label, goodKey) => {
      const res = mockRes();
      const next = await run(idempotent(), mockReq({ key: goodKey }), res);

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith();
    });
  });

  // -------------------------------------------------------------------- auth
  describe('authentication', () => {
    it('returns 401 when req.user is missing', async () => {
      const res = mockRes();
      const next = await run(idempotent(), mockReq({ user: undefined }), res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        error: { code: 'UNAUTHENTICATED', message: 'Authentication required' },
      });
      expect(next).not.toHaveBeenCalled();
      expect(db.create).not.toHaveBeenCalled();
    });
  });

  // ------------------------------------------------------------- claiming key
  describe('claiming a new key', () => {
    it('creates the key with the right data, sets req.idempotencyId and calls next()', async () => {
      const req = mockReq();
      const res = mockRes();
      const next = await run(idempotent(), req, res);

      expect(db.create).toHaveBeenCalledTimes(1);
      expect(db.create).toHaveBeenCalledWith({
        data: {
          key: VALID_KEY,
          userId: USER_ID,
          method: 'POST',
          path: '/api/v1/orders/',
          requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
          lockedAt: NOW,
          expiresAt: new Date(NOW.getTime() + TTL_MS),
        },
      });
      expect(req.idempotencyId).toBe('row-1');
      expect(next).toHaveBeenCalledWith();
    });

    it('produces the same fingerprint regardless of object key order', async () => {
      await run(idempotent(), mockReq({ body: { a: 1, b: { x: 1, y: 2 } }, query: { p: '1', q: '2' } }), mockRes());
      await run(idempotent(), mockReq({ body: { b: { y: 2, x: 1 }, a: 1 }, query: { q: '2', p: '1' } }), mockRes());

      const [first, second] = db.create.mock.calls.map((c) => c[0].data.requestHash);
      expect(first).toBe(second);
    });

    it('produces different fingerprints for different bodies, methods and paths', async () => {
      await run(idempotent(), mockReq({ body: { amount: 10 } }), mockRes());
      await run(idempotent(), mockReq({ body: { amount: 11 } }), mockRes());
      await run(idempotent(), mockReq({ method: 'PUT' }), mockRes());
      await run(idempotent(), mockReq({ path: '/other' }), mockRes());

      const hashes = db.create.mock.calls.map((c) => c[0].data.requestHash);
      expect(new Set(hashes).size).toBe(4);
    });

    it('treats an undefined body like an empty object', async () => {
      await run(idempotent(), mockReq({ body: undefined }), mockRes());
      await run(idempotent(), mockReq({ body: {} }), mockRes());

      const [a, b] = db.create.mock.calls.map((c) => c[0].data.requestHash);
      expect(a).toBe(b);
    });

    it('forwards unexpected DB errors (non-P2002) to next(err)', async () => {
      const boom = new Error('db down');
      db.create.mockRejectedValue(boom);

      const res = mockRes();
      const next = await run(idempotent(), mockReq(), res);

      expect(next).toHaveBeenCalledWith(boom);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('treats a P2002 with a different error class as unexpected', async () => {
      const boom = Object.assign(new Error('weird'), { code: 'P2002' }); // not a PrismaClientKnownRequestError
      db.create.mockRejectedValue(boom);

      const next = await run(idempotent(), mockReq(), mockRes());

      expect(next).toHaveBeenCalledWith(boom);
    });

    it('treats other Prisma error codes as unexpected', async () => {
      const err = new mocks.PrismaClientKnownRequestError('nope', { code: 'P2025' });
      db.create.mockRejectedValue(err);

      const next = await run(idempotent(), mockReq(), mockRes());

      expect(next).toHaveBeenCalledWith(err);
    });
  });

  // ------------------------------------------------------ existing key (P2002)
  describe('key already exists', () => {
    beforeEach(() => {
      db.create.mockRejectedValue(uniqueViolation());
    });

    // Needed because mockExistingRow reads the hash from the create call
    const prime = () => {
      db.create.mockRejectedValue(uniqueViolation());
    };

    it('looks the row up by the (userId, key) composite', async () => {
      prime();
      mockExistingRow({ status: 'COMPLETED', responseCode: 201, responseBody: { ok: true } });

      await run(idempotent(), mockReq(), mockRes());

      expect(db.findUnique).toHaveBeenCalledWith({
        where: { userId_key: { userId: USER_ID, key: VALID_KEY } },
      });
    });

    it('returns 409 IDEMPOTENCY_RETRY with Retry-After when the row vanished', async () => {
      db.findUnique.mockResolvedValue(null);

      const res = mockRes();
      const next = await run(idempotent(), mockReq(), res);

      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '1');
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.objectContaining({ code: 'IDEMPOTENCY_RETRY' }),
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('returns 422 when the key was reused with a different request', async () => {
      mockExistingRow({ requestHash: 'some-other-hash', status: 'COMPLETED' });

      const res = mockRes();
      const next = await run(idempotent(), mockReq(), res);

      expect(res.status).toHaveBeenCalledWith(422);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }),
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('replays the stored response for a COMPLETED key', async () => {
      const stored = { id: 'order-1', total: 10 };
      mockExistingRow({ status: 'COMPLETED', responseCode: 201, responseBody: stored });

      const res = mockRes();
      const next = await run(idempotent(), mockReq(), res);

      expect(res.setHeader).toHaveBeenCalledWith('Idempotent-Replayed', 'true');
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(stored);
      expect(next).not.toHaveBeenCalled();
      expect(db.updateMany).not.toHaveBeenCalled();
    });

    it('falls back to 200 when a COMPLETED row has no responseCode', async () => {
      mockExistingRow({ status: 'COMPLETED', responseCode: null, responseBody: { ok: true } });

      const res = mockRes();
      await run(idempotent(), mockReq(), res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('returns 409 REQUEST_IN_PROGRESS while another request holds a fresh lock', async () => {
      mockExistingRow({ status: 'IN_PROGRESS', lockedAt: new Date(NOW.getTime() - 5_000) });

      const res = mockRes();
      const next = await run(idempotent(), mockReq(), res);

      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '2');
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.objectContaining({ code: 'REQUEST_IN_PROGRESS' }),
      });
      expect(next).not.toHaveBeenCalled();
      expect(db.updateMany).not.toHaveBeenCalled();
    });

    it('does not treat a lock exactly at the timeout as stale', async () => {
      mockExistingRow({ status: 'IN_PROGRESS', lockedAt: new Date(NOW.getTime() - LOCK_TIMEOUT_MS) });

      const res = mockRes();
      await run(idempotent(), mockReq(), res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(db.updateMany).not.toHaveBeenCalled();
    });

    it('reclaims a stale IN_PROGRESS lock with compare-and-swap', async () => {
      const lockedAt = new Date(NOW.getTime() - LOCK_TIMEOUT_MS - 1);
      mockExistingRow({ status: 'IN_PROGRESS', lockedAt });

      const req = mockReq();
      const res = mockRes();
      const next = await run(idempotent(), req, res);

      expect(db.updateMany).toHaveBeenCalledWith({
        where: { id: 'row-1', status: 'IN_PROGRESS', lockedAt },
        data: {
          requestHash: expect.any(String),
          status: 'IN_PROGRESS',
          lockedAt: NOW,
          expiresAt: new Date(NOW.getTime() + TTL_MS),
          responseCode: null,
          responseBody: mocks.DbNull,
          completedAt: null,
        },
      });
      expect(req.idempotencyId).toBe('row-1');
      expect(next).toHaveBeenCalledWith();
    });

    it('reclaims an expired key (even if COMPLETED) and ignores a hash mismatch', async () => {
      mockExistingRow({
        status: 'COMPLETED',
        requestHash: 'old-different-hash',
        expiresAt: new Date(NOW.getTime() - 1),
        responseCode: 201,
        responseBody: { old: true },
      });

      const req = mockReq();
      const res = mockRes();
      const next = await run(idempotent(), req, res);

      expect(res.setHeader).not.toHaveBeenCalledWith('Idempotent-Replayed', 'true');
      expect(db.updateMany).toHaveBeenCalledTimes(1);
      expect(req.idempotencyId).toBe('row-1');
      expect(next).toHaveBeenCalledWith();
    });

    it('returns 409 when another request wins the reclaim race (count !== 1)', async () => {
      mockExistingRow({ status: 'IN_PROGRESS', lockedAt: new Date(NOW.getTime() - LOCK_TIMEOUT_MS - 1) });
      db.updateMany.mockResolvedValue({ count: 0 });

      const req = mockReq();
      const res = mockRes();
      const next = await run(idempotent(), req, res);

      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '2');
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.objectContaining({ code: 'REQUEST_IN_PROGRESS' }),
      });
      expect(next).not.toHaveBeenCalled();
      expect(req.idempotencyId).toBeUndefined();
    });

    it('forwards findUnique errors to next(err)', async () => {
      const boom = new Error('read failed');
      db.findUnique.mockRejectedValue(boom);

      const next = await run(idempotent(), mockReq(), mockRes());

      expect(next).toHaveBeenCalledWith(boom);
    });

    it('forwards reclaim (updateMany) errors to next(err)', async () => {
      mockExistingRow({ status: 'IN_PROGRESS', lockedAt: new Date(NOW.getTime() - LOCK_TIMEOUT_MS - 1) });
      const boom = new Error('update failed');
      db.updateMany.mockRejectedValue(boom);

      const next = await run(idempotent(), mockReq(), mockRes());

      expect(next).toHaveBeenCalledWith(boom);
    });
  });

  // ------------------------------------------------------ persisting outcome
  describe('persisting the handler outcome on response finish', () => {
    it('marks the key COMPLETED and stores the captured body on 2xx', async () => {
      const res = mockRes();
      await run(idempotent(), mockReq(), res);

      // handler runs
      res.statusCode = 201;
      res.json({ id: 'order-1' });
      res.emit('finish');
      await flush();

      expect(db.updateMany).toHaveBeenCalledWith({
        where: { id: 'row-1', status: 'IN_PROGRESS' },
        data: {
          status: 'COMPLETED',
          responseCode: 201,
          responseBody: { id: 'order-1' },
          completedAt: NOW,
        },
      });
      expect(db.deleteMany).not.toHaveBeenCalled();
    });

    it('still sends the body to the client through the original res.json', async () => {
      const res = mockRes();
      const originalJson = res.json;
      await run(idempotent(), mockReq(), res);

      res.json({ hello: 'world' });

      expect(originalJson).toHaveBeenCalledWith({ hello: 'world' });
    });

    it('stores JsonNull when a 2xx response had no JSON body', async () => {
      const res = mockRes();
      await run(idempotent(), mockReq(), res);

      res.statusCode = 204;
      res.emit('finish');
      await flush();

      expect(db.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ responseCode: 204, responseBody: mocks.JsonNull }),
        }),
      );
    });

    it.each([400, 404, 409, 422, 500])(
      'releases the key (deleteMany) on a %i response so the client can retry',
      async (status) => {
        const res = mockRes();
        await run(idempotent(), mockReq(), res);

        res.statusCode = status;
        res.json({ error: 'nope' });
        res.emit('finish');
        await flush();

        expect(db.deleteMany).toHaveBeenCalledWith({ where: { id: 'row-1', status: 'IN_PROGRESS' } });
        expect(db.updateMany).not.toHaveBeenCalled();
      },
    );

    it('treats 3xx as a non-success and releases the key', async () => {
      const res = mockRes();
      await run(idempotent(), mockReq(), res);

      res.statusCode = 302;
      res.emit('finish');
      await flush();

      expect(db.deleteMany).toHaveBeenCalledTimes(1);
      expect(db.updateMany).not.toHaveBeenCalled();
    });

    it('uses the reclaimed row id when persisting', async () => {
      db.create.mockRejectedValue(uniqueViolation());
      mockExistingRow({
        id: 'row-reclaimed',
        status: 'IN_PROGRESS',
        lockedAt: new Date(NOW.getTime() - LOCK_TIMEOUT_MS - 1),
      });
      db.updateMany.mockResolvedValueOnce({ count: 1 }); // the reclaim

      const res = mockRes();
      await run(idempotent(), mockReq(), res);

      db.updateMany.mockClear();
      res.statusCode = 200;
      res.json({ ok: true });
      res.emit('finish');
      await flush();

      expect(db.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'row-reclaimed', status: 'IN_PROGRESS' } }),
      );
    });

    it('logs (and does not throw) when persisting a 2xx outcome fails', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const boom = new Error('write failed');
      db.updateMany.mockRejectedValue(boom);

      const res = mockRes();
      await run(idempotent(), mockReq(), res);

      res.statusCode = 200;
      res.json({ ok: true });
      res.emit('finish');
      await flush();

      expect(errSpy).toHaveBeenCalledWith('[idempotency] finalize failed', { id: 'row-1', e: boom });
    });

    it('logs (and does not throw) when releasing the key fails', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const boom = new Error('delete failed');
      db.deleteMany.mockRejectedValue(boom);

      const res = mockRes();
      await run(idempotent(), mockReq(), res);

      res.statusCode = 500;
      res.emit('finish');
      await flush();

      expect(errSpy).toHaveBeenCalledWith('[idempotency] finalize failed', { id: 'row-1', e: boom });
    });

    it('does not register a finish listener when the request is rejected early', async () => {
      const res = mockRes();
      await run(idempotent(), mockReq({ key: undefined }), res);

      expect(res.listenerCount('finish')).toBe(0);
    });
  });
});
