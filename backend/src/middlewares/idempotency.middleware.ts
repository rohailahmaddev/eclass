import { createHash } from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { prisma } from '../db/prisma.js';
import { Prisma } from '../generated/prisma/client.js';

const KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/; // UUIDs fit
const TTL_MS = 24 * 60 * 60 * 1000;            // keys live 24h
const LOCK_TIMEOUT_MS = 30_000;                // in-progress lock considered stale after 30s

declare module 'express-serve-static-core' {
  interface Request {
    idempotencyId?: string;
  }
}

// Stable JSON: object key order must not change the fingerprint
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = canonicalize((value as Record<string, unknown>)[k]);
        return acc;
      }, {});
  }
  return value;
}

function fingerprint(req: Request): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        m: req.method,
        p: req.baseUrl + req.path,
        q: canonicalize(req.query),
        b: canonicalize(req.body ?? {}),
      }),
    )
    .digest('hex');
}

function fail(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({ error: { code, message } });
}

interface Options {
  required?: boolean; // reject requests without the header (default true)
}

export function idempotent({ required = true }: Options = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = req.header('Idempotency-Key');

      if (!key) {
        return required
          ? fail(res, 400, 'IDEMPOTENCY_KEY_MISSING', 'Idempotency-Key header is required')
          : next();
      }
      if (!KEY_PATTERN.test(key)) {
        return fail(res, 400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be 16-128 chars (A-Z a-z 0-9 _ -)');
      }

      const userId = (req as any).user?.id as string | undefined; // set by your auth middleware
      if (!userId) return fail(res, 401, 'UNAUTHENTICATED', 'Authentication required');

      const requestHash = fingerprint(req);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + TTL_MS);

      // ---- 1. Try to claim the key atomically ----
      let ownedId: string | null = null;
      try {
        const created = await prisma.idempotencyKey.create({
          data: {
            key,
            userId,
            method: req.method,
            path: req.baseUrl + req.path,
            requestHash,
            lockedAt: now,
            expiresAt,
          },
        });
        ownedId = created.id;
      } catch (err) {
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err?.code === 'P2002')) throw err;
      }

      // ---- 2. Key already exists: decide replay / conflict / reclaim ----
      if (!ownedId) {
        const existing = await prisma.idempotencyKey.findUnique({
          where: { userId_key: { userId, key } },
        });

        // Row vanished between insert and read (released by another request): ask client to retry
        if (!existing) {
          res.setHeader('Retry-After', '1');
          return fail(res, 409, 'IDEMPOTENCY_RETRY', 'Please retry the request');
        }

        const expired = existing.expiresAt < now;
        const staleLock =
          existing.status === 'IN_PROGRESS' && now.getTime() - existing.lockedAt.getTime() > LOCK_TIMEOUT_MS;

        if (!expired && existing.requestHash !== requestHash) {
          return fail(res, 422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request');
        }

        if (!expired && existing.status === 'COMPLETED') {
          res.setHeader('Idempotent-Replayed', 'true');
          return res.status(existing.responseCode ?? 200).json(existing.responseBody);
        }

        if (!expired && !staleLock) {
          res.setHeader('Retry-After', '2');
          return fail(res, 409, 'REQUEST_IN_PROGRESS', 'A request with this key is still being processed');
        }

        // Expired or stale lock: reclaim with compare-and-swap so only one request wins
        const reclaimed = await prisma.idempotencyKey.updateMany({
          where: { id: existing.id, status: existing.status, lockedAt: existing.lockedAt },
          data: {
            requestHash,
            status: 'IN_PROGRESS',
            lockedAt: now,
            expiresAt,
            responseCode: null,
            responseBody: Prisma.DbNull,
            completedAt: null,
          },
        });
        if (reclaimed.count !== 1) {
          res.setHeader('Retry-After', '2');
          return fail(res, 409, 'REQUEST_IN_PROGRESS', 'A request with this key is still being processed');
        }
        ownedId = existing.id;
      }

      // ---- 3. We own the key: run the handler, then persist the outcome ----
      req.idempotencyId = ownedId;
      let captured: unknown;
      const originalJson = res.json.bind(res);
      res.json = (body: unknown) => {
        captured = body;
        return originalJson(body);
      };

      res.on('finish', () => {
        const id = ownedId!;
        const persist =
          res.statusCode >= 200 && res.statusCode < 300
            ? prisma.idempotencyKey.updateMany({
                // status guard: a handler that already completed the row inside its own transaction is left alone
                where: { id, status: 'IN_PROGRESS' },
                data: {
                  status: 'COMPLETED',
                  responseCode: res.statusCode,
                  responseBody: captured === undefined ? Prisma.JsonNull : (captured as Prisma.InputJsonValue),
                  completedAt: new Date(),
                },
              })
            : // non-2xx: release the key so the client can retry
              prisma.idempotencyKey.deleteMany({ where: { id, status: 'IN_PROGRESS' } });

        persist.catch((e) => console.error('[idempotency] finalize failed', { id, e }));
      });

      return next();
    } catch (err) {
      return next(err);
    }
  };
}
