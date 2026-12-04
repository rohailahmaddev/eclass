import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";

// Wrap the repo so every call hits the real DB by default, while individual tests can inject a
// one-off failure with mockRejectedValueOnce (a spy on `prisma.user` would NOT intercept the
// transaction's own `tx` client).
vi.mock("../../../modules/auth/auth.repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../modules/auth/auth.repository")>();
  return { ...actual, updateUserByIdRepo: vi.fn(actual.updateUserByIdRepo) };
});

import app from "../../../app"; // ADJUST if app is a named export
import { prisma } from "../../../db/prisma";
import { Prisma } from "../../../generated/prisma/client";
import { updateUserByIdRepo } from "../../../modules/auth/auth.repository";
import {
  assertTestDatabase,
  cleanupTestData,
  createUser,
  createEmailToken,
  newRawToken,
} from "./authFixtures";

const BASE = "/api/v1/auth"; // ADJUST to where routes/v1/index.ts mounts the auth router

// Unique Idempotency-Key per call so idempotent() never replays a cached response.
const verify = (token: string, key: string = randomUUID()) =>
  request(app).post(`${BASE}/verify-email/${token}`).set("Idempotency-Key", key);

const getUser = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });
const tokenExists = async (id: string) => (await prisma.authToken.count({ where: { id } })) === 1;

describe("POST /verify-email/:token (integration)", () => {
  beforeAll(async () => {
    assertTestDatabase();
    await prisma.$connect();
  });
  beforeEach(cleanupTestData);
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTestData();
  });
  afterAll(async () => {
    await cleanupTestData();
    await prisma.$disconnect();
  });

  describe("happy path", () => {
    it("returns 200, sets emailVerifiedAt and consumes the token", async () => {
      const user = await createUser();
      const { raw, row } = await createEmailToken(user.id);

      const res = await verify(raw);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ statusCode: 200, message: "Email verified successfully." });
      expect((await getUser(user.id)).emailVerifiedAt).toBeInstanceOf(Date);
      expect(await tokenExists(row.id)).toBe(false);
    });

    it("accepts an uppercase-hex token (schema lowercases it)", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id);
      expect((await verify(raw.toUpperCase())).status).toBe(200);
    });

    it("stores only a hash of the token, never the raw value", async () => {
      const user = await createUser();
      const { raw, row } = await createEmailToken(user.id);
      expect(row.tokenHash).not.toContain(raw);
    });

    it("does not touch the user's other tokens", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id);
      const other = await createEmailToken(user.id, { type: "password_reset" });

      await verify(raw);

      expect(await tokenExists(other.row.id)).toBe(true);
    });
  });

  describe("response shape / sensitive data", () => {
    it("returns only id, email, fullName and role - never passwordHash", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id);

      const res = await verify(raw);

      expect(res.status).toBe(200);
      expect(Object.keys(res.body.data).sort()).toEqual(["email", "fullName", "id", "role"]);
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|not-a-real-hash/i);
    });
  });

  describe("invalid tokens -> 400", () => {
    it("rejects a well-formed token that does not exist", async () => {
      const res = await verify(newRawToken());
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe("Invalid or expired token.");
    });

    it("rejects an expired token; user stays unverified", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id, { expiresInMs: -1000 });

      expect((await verify(raw)).status).toBe(400);
      expect((await getUser(user.id)).emailVerifiedAt).toBeNull();
    });

    it("rejects a token of another type (no cross-purpose use) and leaves it intact", async () => {
      const user = await createUser();
      const { raw, row } = await createEmailToken(user.id, { type: "password_reset" });

      expect((await verify(raw)).status).toBe(400);
      expect((await getUser(user.id)).emailVerifiedAt).toBeNull();
      expect(await tokenExists(row.id)).toBe(true);
    });
  });

  describe("replay / single use", () => {
    it("rejects reuse of the same token with 400", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id);

      expect((await verify(raw)).status).toBe(200);
      expect((await verify(raw)).status).toBe(400);
    });

    it("a replay does not overwrite the original emailVerifiedAt", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id);

      await verify(raw);
      const first = (await getUser(user.id)).emailVerifiedAt;
      await verify(raw);
      const second = (await getUser(user.id)).emailVerifiedAt;

      expect(second?.getTime()).toBe(first?.getTime());
    });
  });

  describe("concurrency", () => {
    it("5 parallel requests with the same token: exactly one 200, the rest 400, no 500s", async () => {
      const user = await createUser();
      const { raw, row } = await createEmailToken(user.id);

      const results = await Promise.all(Array.from({ length: 5 }, () => verify(raw)));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 400, 400, 400, 400]);
      expect((await getUser(user.id)).emailVerifiedAt).not.toBeNull();
      expect(await tokenExists(row.id)).toBe(false);
    });
  });

  describe("input validation / injection -> 400 before touching the DB", () => {
    it.each([
      ["too short", "abc"],
      ["63 chars", "a".repeat(63)],
      ["65 chars", "a".repeat(65)],
      ["non-hex", "z".repeat(64)],
      ["SQL injection", encodeURIComponent("' OR 1=1; DROP TABLE users;--".padEnd(64, "a"))],
      ["XSS", encodeURIComponent("<script>alert(1)</script>".padEnd(64, "a"))],
      ["encoded null byte", "a".repeat(63) + "%00"],
    ])("rejects %s", async (_l, token) => {
      const spy = vi.spyOn(prisma, "$transaction");
      const res = await verify(token);
      expect(res.status).toBe(400);
      expect(spy).not.toHaveBeenCalled();
    });

    it("never reflects malicious input in the response body", async () => {
      const payload = "<script>alert(1)</script>".padEnd(64, "a");
      const res = await verify(encodeURIComponent(payload));
      expect(JSON.stringify(res.body)).not.toContain("<script>");
    });

    it("an SQL-injection token changes no data", async () => {
      const user = await createUser();
      const { row } = await createEmailToken(user.id);
      await verify(encodeURIComponent("' OR '1'='1".padEnd(64, "a")));
      expect((await getUser(user.id)).emailVerifiedAt).toBeNull();
      expect(await tokenExists(row.id)).toBe(true);
    });
  });

  describe("access control", () => {
    it("verifies only the token owner, never another user", async () => {
      const a = await createUser();
      const b = await createUser();
      const { raw } = await createEmailToken(a.id);
      const tokB = await createEmailToken(b.id);

      await verify(raw);

      expect((await getUser(a.id)).emailVerifiedAt).not.toBeNull();
      expect((await getUser(b.id)).emailVerifiedAt).toBeNull();
      expect(await tokenExists(tokB.row.id)).toBe(true);
    });

    it("needs no session (public link)", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id);
      expect((await verify(raw)).status).toBe(200); // no Authorization header / cookie
    });
  });

  describe("HTTP method", () => {
    it("GET no longer verifies (state change only via POST)", async () => {
      const user = await createUser();
      const { raw, row } = await createEmailToken(user.id);

      const res = await request(app).get(`${BASE}/verify-email/${raw}`);

      expect(res.status).toBe(404);
      expect((await getUser(user.id)).emailVerifiedAt).toBeNull();
      expect(await tokenExists(row.id)).toBe(true);
    });
  });

  describe("failure handling and rollback", () => {
    it("update failure -> 500, token NOT consumed (transaction rolled back), user unverified", async () => {
      const user = await createUser();
      const { raw, row } = await createEmailToken(user.id);
      vi.mocked(updateUserByIdRepo).mockRejectedValueOnce(new Error("write failed"));

      const res = await verify(raw);

      expect(res.status).toBe(500);
      expect(await tokenExists(row.id)).toBe(true); // delete was rolled back
      expect((await getUser(user.id)).emailVerifiedAt).toBeNull();
    });

    it("the token still works after a rolled-back failure (retry safe)", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id);
      vi.mocked(updateUserByIdRepo).mockRejectedValueOnce(new Error("transient"));

      expect((await verify(raw)).status).toBe(500);
      expect((await verify(raw)).status).toBe(200);
    });

    it("P2025 during update -> 400 (not 500) and the token is not consumed", async () => {
      const user = await createUser();
      const { raw, row } = await createEmailToken(user.id);
      vi.mocked(updateUserByIdRepo).mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Record to update not found.", {
          code: "P2025",
          clientVersion: "test",
        }),
      );

      const res = await verify(raw);

      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe("Invalid or expired token.");
      expect(await tokenExists(row.id)).toBe(true);
    });

    it("database outage -> generic 500 with no stack, host or credentials", async () => {
      const user = await createUser();
      const { raw } = await createEmailToken(user.id);
      vi.spyOn(prisma, "$transaction").mockRejectedValue(
        new Error("connect ECONNREFUSED 10.0.0.5:5432 postgres://user:secret@db"),
      );

      const res = await verify(raw);

      console.log("res.body", res.body);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(
        /ECONNREFUSED|postgres:\/\/|secret|at .*\.ts:\d+|node_modules/,
      );
    });
  });

  it.todo("rate limiting: > N requests/min from one IP gets 429 (no limiter on this route yet)");
  it.todo("idempotency: same Idempotency-Key replays the cached response (confirm idempotent() semantics first)");
  it.todo("httpLogger redacts the token path segment (assert on captured log output)");
});
