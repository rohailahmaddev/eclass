import { randomBytes, randomUUID } from "node:crypto";
import { prisma } from "../../../db/prisma.js";
import { hashToken } from "../../../modules/auth/auth.utils.js"; // same sha256 helper the service uses

export const TEST_EMAIL_PREFIX = "vitest-verify-";
const DATABASE_URL = "postgresql://eclass_test:eclassTest@localhost:5432/eclass_test_db?schema=public";


/** Refuse to run destructive DB tests against anything that is not clearly a test DB. */
export const assertTestDatabase = () => {
  const url = DATABASE_URL ?? "";
  if (!/test/i.test(url)) {
    throw new Error(
      `Refusing to run integration tests: DATABASE_URL must point to a *test* database (got "${url.replace(/:\/\/.*@/, "://***@")}").`,
    );
  }
};

/** ADJUST required fields to match your Prisma `User` model. */
export const createUser = async (overrides: Record<string, unknown> = {}) =>
  prisma.user.create({
    data: {
      email: `${TEST_EMAIL_PREFIX}${randomUUID()}@example.com`,
      passwordHash: "not-a-real-hash",
      fullName: "Test User",
      role: "TEACHER",
      ...overrides,
    } as any,
  });

export const newRawToken = () => randomBytes(32).toString("hex"); // 64 hex chars

export const createEmailToken = async (
  userId: string,
  opts: { raw?: string; type?: string; expiresInMs?: number } = {},
) => {
  const raw = opts.raw ?? newRawToken();
  const row = await prisma.authToken.create({
    data: {
      userId,
      type: (opts.type ?? "email_verification") as any,
      tokenHash: hashToken(raw),
      expiresAt: new Date(Date.now() + (opts.expiresInMs ?? 60 * 60 * 1000)),
    } as any,
  });
  return { raw, row };
};

export const cleanupTestData = async () => {
  const users = await prisma.user.findMany({
    where: { email: { startsWith: TEST_EMAIL_PREFIX } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  if (!ids.length) return;
  await prisma.authToken.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
};
