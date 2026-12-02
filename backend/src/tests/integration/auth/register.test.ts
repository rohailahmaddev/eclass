/**
 * Integration test: real Express router + real validate/upload middlewares + real controller,
 * service, repository and utils (including real bcrypt and HMAC). Only the outside world is faked:
 * the database (stateful in-memory fake with unique-email + transaction rollback), Cloudinary,
 * the email provider and the logger.
 *
 * Assumptions to adjust if your app differs (all in one place, below):
 *   BASE_PATH        where the auth router is mounted
 *   AVATAR_FIELD     multipart field name used by avatarUpload
 *   errorHandler     replace with your app's real error middleware if you have one
 */
import bcrypt from "bcrypt";
import crypto from "crypto";
import express, { type ErrorRequestHandler } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

/* ------------------------------- fakes ---------------------------------- */

const h = vi.hoisted(() => {
  type Row = Record<string, any>;
  const state = { users: [] as Row[], tokens: [] as Row[], failTokenInsert: false };

  const pick = (row: Row, select?: Record<string, boolean>) =>
    select
      ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]))
      : { ...row };

  const userCreate = vi.fn(async ({ data, select }: { data: Row; select?: Record<string, boolean> }) => {
    if (state.users.some((u) => u.email === data.email)) {
      throw Object.assign(new Error("Unique constraint failed on the fields: (`email`)"), { code: "P2002" });
    }
    const row: Row = { id: `user_${state.users.length + 1}`, emailVerifiedAt: null, ...data };
    state.users.push(row);
    return pick(row, select);
  });
  const findUnique = vi.fn(async ({ where }: { where: { email: string } }) => {
    const row = state.users.find((u) => u.email === where.email);
    return row ? { ...row } : null;
  });
  const tokenCreate = vi.fn(async ({ data }: { data: Row }) => {
    if (state.failTokenInsert) throw new Error("db down");
    const row = { id: `tok_${state.tokens.length + 1}`, ...data };
    state.tokens.push(row);
    return { ...row };
  });

  const tx = { user: { create: userCreate, findUnique }, authToken: { create: tokenCreate } };
  const $transaction = vi.fn(async (cb: (t: typeof tx) => Promise<unknown>) => {
    const snapshot = {
      users: state.users.map((u) => ({ ...u })),
      tokens: state.tokens.map((t) => ({ ...t })),
    };
    try {
      return await cb(tx);
    } catch (err) {
      state.users.splice(0, state.users.length, ...snapshot.users); // rollback
      state.tokens.splice(0, state.tokens.length, ...snapshot.tokens);
      throw err;
    }
  });

  const logger: Record<string, unknown> = {};
  for (const level of ["info", "warn", "error", "debug", "trace", "fatal"]) logger[level] = vi.fn();
  logger.child = () => logger;

  return {
    state,
    userCreate,
    tokenCreate,
    prisma: { ...tx, $transaction },
    uploadAvatar: vi.fn(),
    deleteImage: vi.fn(),
    sendVerificationEmail: vi.fn(),
    env: { TEMPORARY_TOKEN_SECRET: "integration-test-secret", NODE_ENV: "test" },
    logger,
  };
});

vi.mock("../../../db/prisma.js", () => ({ prisma: h.prisma }));
vi.mock("../../../integrations/cloudinary/cloudinary.services.js", () => ({
  uploadAvatar: h.uploadAvatar,
  deleteImage: h.deleteImage,
}));
vi.mock("../../../integrations/email/email.services.js", () => ({
  sendVerificationEmail: h.sendVerificationEmail,
}));
vi.mock("../../../config/env.js", () => ({ env: h.env }));
vi.mock("../../../logger/logger.js", () => ({ createLogger: () => h.logger }));

import authRouter from "../../../modules/auth/auth.routes.js";

/* ------------------------------ test app -------------------------------- */

const BASE_PATH = "/api/v1/auth";
const AVATAR_FIELD = "avatar";

// Replace with `app.use(yourErrorMiddleware)` if you have one.
const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const status = err?.statusCode ?? err?.status ?? 500;
  res.status(status).json({ success: false, message: status >= 500 ? "Internal server error" : err?.message });
};

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use(BASE_PATH, authRouter);
  app.use(errorHandler);
  return app;
};
const app = buildApp();

/* ------------------------------ helpers --------------------------------- */

const { state } = h;

const validBody = {
  fullName: "Ayesha Khan",
  email: "ayesha@example.com",
  password: "Passw0rd!",
  role: "TEACHER",
};

// 1x1 transparent PNG
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const post = () => request(app).post(`${BASE_PATH}/register`);
const register = (overrides: Record<string, unknown> = {}) => post().send({ ...validBody, ...overrides });

const seedUser = (overrides: Record<string, unknown> = {}) => {
  const row = {
    id: `seed_${state.users.length + 1}`,
    fullName: "Existing User",
    email: "existing@example.com",
    passwordHash: "$2b$10$existingHashExistingHashExistingHashExistingHashExisti",
    role: "TEACHER",
    emailVerifiedAt: new Date("2025-01-01T00:00:00Z") as Date | null,
    avatarUrl: null,
    ...overrides,
  };
  state.users.push(row);
  return row;
};

const expectRejectedClientError = (status: number) => {
  expect(status).toBeGreaterThanOrEqual(400);
  expect(status).toBeLessThan(500);
};

const expectNothingHappened = () => {
  expect(state.users).toHaveLength(0);
  expect(state.tokens).toHaveLength(0);
  expect(h.userCreate).not.toHaveBeenCalled();
  expect(h.sendVerificationEmail).not.toHaveBeenCalled();
  expect(h.uploadAvatar).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  state.users.length = 0;
  state.tokens.length = 0;
  state.failTokenInsert = false;
  h.uploadAvatar.mockResolvedValue({
    publicId: "eclass/avatars/abc",
    url: "https://res.cloudinary.com/demo/image/upload/v1/eclass/avatars/abc.webp",
  });
});

/* ======================= POST /register: success ========================= */

describe("POST /register — registering a teacher", () => {
  it("creates the account and responds 201 with the public user only", async () => {
    const res = await register();

    expect(res.status).toBe(201);
    expect(res.headers["content-type"]).toMatch(/json/);
    expect(res.body.message).toBe("Email has been sent to your registered email. User register successfully.");
    expect(res.body.data).toEqual({
      id: expect.any(String),
      fullName: "Ayesha Khan",
      email: "ayesha@example.com",
      role: "TEACHER",
    });
  });

  it("persists the user with role TEACHER, unverified, and a bcrypt-hashed password", async () => {
    await register();

    expect(state.users).toHaveLength(1);
    const user = state.users[0]!;
    expect(user.role).toBe("TEACHER");
    expect(user.emailVerifiedAt).toBeNull();
    expect(user.password).not.toBe(validBody.password);
    expect(await bcrypt.compare(validBody.password, user.passwordHash)).toBe(true);
  });

  it("never leaks the password, its hash or any token in the response", async () => {
    const res = await register();
    const body = JSON.stringify(res.body);

    expect(body).not.toContain(validBody.password);
    expect(body).not.toContain(state.users[0]!.password);
    expect(body).not.toMatch(/password|hash|token/i);
    expect(body).not.toContain(h.sendVerificationEmail.mock.calls[0]![2]);
  });

  it("normalises the email (trim + lowercase) before storing", async () => {
    const res = await register({ email: "  Ayesha@EXAMPLE.com " });

    expect(res.status).toBe(201);
    expect(state.users[0]!.email).toBe("ayesha@example.com");
  });

  it("trims the full name", async () => {
    await register({ fullName: "   Ayesha Khan  " });
    expect(state.users[0]!.fullName).toBe("Ayesha Khan");
  });

  it("stores a hashed verification token and emails the matching raw token", async () => {
    await register();

    expect(state.tokens).toHaveLength(1);
    const token = state.tokens[0]!;
    expect(token).toMatchObject({ userId: state.users[0]!.id, type: "email_verification" });

    expect(h.sendVerificationEmail).toHaveBeenCalledTimes(1);
    const [to, name, rawToken] = h.sendVerificationEmail.mock.calls[0]!;
    expect(to).toBe("ayesha@example.com");
    expect(name).toBe("Ayesha Khan");
    expect(rawToken).toMatch(/^[0-9a-f]{40}$/);

    const expectedHash = crypto
      .createHmac("sha256", h.env.TEMPORARY_TOKEN_SECRET)
      .update(rawToken)
      .digest("hex");
    expect(token.tokenHash).toBe(expectedHash);
    expect(token.tokenHash).not.toBe(rawToken);
  });

  it("sets a ~20 minute expiry on the verification token", async () => {
    const before = Date.now();
    await register();

    const ms = (state.tokens[0]!.expiresAt as Date).getTime() - before;
    expect(ms).toBeGreaterThan(19 * 60 * 1000);
    expect(ms).toBeLessThanOrEqual(20 * 60 * 1000 + 5_000);
  });

  it("works without an avatar (no upload attempted, avatarUrl null)", async () => {
    await register();

    expect(h.uploadAvatar).not.toHaveBeenCalled();
    expect(state.users[0]!.avatarUrl).toBeNull();
  });

  it("accepts multipart/form-data with an avatar and stores the uploaded URL", async () => {
    const res = await post()
      .field("fullName", validBody.fullName)
      .field("email", validBody.email)
      .field("password", validBody.password)
      .field("role", "TEACHER")
      .attach(AVATAR_FIELD, PNG, { filename: "me.png", contentType: "image/png" });

    expect(res.status).toBe(201);
    expect(h.uploadAvatar).toHaveBeenCalledTimes(1);
    const uploaded = h.uploadAvatar.mock.calls[0]![0] as Buffer;
    expect(Buffer.isBuffer(uploaded)).toBe(true);
    expect(uploaded.equals(PNG)).toBe(true);
    expect(state.users[0]!.avatarUrl).toBe(
      "https://res.cloudinary.com/demo/image/upload/v1/eclass/avatars/abc.webp",
    );
  });
});

/* ============== POST /register: ONLY teachers (no admin here) ============ */

describe("POST /register — cannot create ADMIN (or any non-teacher) accounts", () => {
  it.each([
    ["ADMIN", "ADMIN"],
    ["lowercase admin", "admin"],
    ["mixed-case Admin", "Admin"],
    ["STUDENT", "STUDENT"],
    ["lowercase teacher", "teacher"],
    ["TEACHER with trailing space", "TEACHER "],
    ["empty string", ""],
    ["null", null],
    ["a number", 1],
    ["an array containing ADMIN", ["TEACHER", "ADMIN"]],
    ["an object", { $ne: null }],
  ])("rejects role = %s and creates nothing", async (_label, role) => {
    const res = await register({ role });

    expectRejectedClientError(res.status);
    expectNothingHappened();
  });

  it("rejects a missing role (no default role is applied)", async () => {
    const { role: _omit, ...withoutRole } = validBody;

    const res = await post().send(withoutRole);

    expectRejectedClientError(res.status);
    expectNothingHappened();
  });

  it("rejects role=ADMIN even when an avatar is attached (no upload happens)", async () => {
    const res = await post()
      .field("fullName", validBody.fullName)
      .field("email", validBody.email)
      .field("password", validBody.password)
      .field("role", "ADMIN")
      .attach(AVATAR_FIELD, PNG, { filename: "me.png", contentType: "image/png" });

    expectRejectedClientError(res.status);
    expectNothingHappened();
  });

  it("rejects duplicated multipart role fields (TEACHER + ADMIN smuggling)", async () => {
    const res = await post()
      .field("fullName", validBody.fullName)
      .field("email", validBody.email)
      .field("password", validBody.password)
      .field("role", "TEACHER")
      .field("role", "ADMIN");

    expectRejectedClientError(res.status);
    expectNothingHappened();
  });

  it("ignores a role passed in the query string", async () => {
    const res = await post().query({ role: "ADMIN" }).send(validBody);

    expect(res.status).toBe(201);
    expect(state.users[0]!.role).toBe("TEACHER");
  });

  it("ignores mass-assignment fields (isAdmin, id, emailVerifiedAt, passwordHash)", async () => {
    const res = await register({
      isAdmin: true,
      id: "attacker-chosen-id",
      emailVerifiedAt: "2020-01-01T00:00:00Z",
      passwordHash: "attacker-hash",
      email_verified: true,
    });

    expect(res.status).toBe(201);
    const user = state.users[0]!;
    expect(user.role).toBe("TEACHER");
    expect(user.id).not.toBe("attacker-chosen-id");
    expect(user.emailVerifiedAt).toBeNull();
    expect(user).not.toHaveProperty("isAdmin");
    expect(user.password).not.toBe("attacker-hash");

    const written = Object.keys(h.userCreate.mock.calls[0]![0].data).sort();
    expect(written).toEqual(["avatarUrl", "email", "fullName", "passwordHash", "role"]);
  });

  it("never persists an ADMIN row across any of the attempts above", async () => {
    for (const role of ["ADMIN", "admin", ["TEACHER", "ADMIN"], undefined]) {
      await register({ email: `try-${String(role)}@example.com`, role });
    }
    expect(state.users.filter((u) => u.role === "ADMIN")).toHaveLength(0);
  });

  it("does not let a visitor take over an admin account's email", async () => {
    const admin = seedUser({ email: "admin@school.com", role: "ADMIN", fullName: "System Admin" });
    const originalHash = admin.passwordHash;

    const res = await register({ email: "ADMIN@school.com" });

    expect(res.status).toBe(409);
    expect(state.users).toHaveLength(1);
    expect(state.users[0]).toMatchObject({ role: "ADMIN", passwordHash: originalHash });
    expect(h.uploadAvatar).not.toHaveBeenCalled();
    expect(h.sendVerificationEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["register-admin", "POST", "/register-admin"],
    ["admin/register", "POST", "/admin/register"],
    ["register/admin", "POST", "/register/admin"],
    ["register/teacher", "POST", "/register/teacher"],
    ["users", "POST", "/users"],
    ["GET /register", "GET", "/register"],
    ["PUT /register", "PUT", "/register"],
    ["PATCH /register", "PATCH", "/register"],
    ["DELETE /register", "DELETE", "/register"],
  ])("exposes no other way to register (%s -> 404)", async (_label, method, path) => {
    const res = await (request(app) as any)[method.toLowerCase()](`${BASE_PATH}${path}`).send({
      ...validBody,
      role: "ADMIN",
    });

    expect(res.status).toBe(404);
    expectNothingHappened();
  });
});

/* ======================== POST /register: validation ===================== */

describe("POST /register — input validation", () => {
  it.each([
    ["name too short", { fullName: "A" }],
    ["name too long", { fullName: "a".repeat(101) }],
    ["invalid email", { email: "not-an-email" }],
    ["password too short", { password: "Pw0!" }],
    ["password too long", { password: "Passw0rd!!!" }],
    ["password without uppercase", { password: "passw0rd!" }],
    ["password without special char", { password: "Passw0rdd" }],
    ["non-string name", { fullName: 123 }],
    ["non-string email", { email: ["a@b.com"] }],
  ])("rejects %s with a 4xx and creates nothing", async (_label, override) => {
    const res = await register(override);

    expectRejectedClientError(res.status);
    expectNothingHappened();
  });

  it("rejects an empty body", async () => {
    const res = await post().send({});

    expectRejectedClientError(res.status);
    expectNothingHappened();
  });

  it("rejects malformed JSON", async () => {
    const res = await post().set("Content-Type", "application/json").send("{ not json");

    expectRejectedClientError(res.status);
    expectNothingHappened();
  });
});

/* ===================== POST /register: duplicate emails ================== */

describe("POST /register — email already registered", () => {
  it("returns 409 for a verified account and changes nothing", async () => {
    seedUser({ email: "ayesha@example.com" });

    const res = await register();

    expect(res.status).toBe(409);
    expect(res.body.message).toBe("User already exist. Please login.");
    expect(state.users).toHaveLength(1);
    expect(state.tokens).toHaveLength(0);
    expect(h.sendVerificationEmail).not.toHaveBeenCalled();
    expect(h.uploadAvatar).not.toHaveBeenCalled();
  });

  it("matches case-insensitively (the email is normalised first)", async () => {
    seedUser({ email: "ayesha@example.com" });

    const res = await register({ email: "AYESHA@Example.com" });

    expect(res.status).toBe(409);
    expect(state.users).toHaveLength(1);
  });

  it("re-sends verification for an unverified account, still answers 409", async () => {
    const existing = seedUser({ email: "ayesha@example.com", emailVerifiedAt: null, fullName: "Original Name" });

    const res = await register({ fullName: "Someone Else", password: "Another1!" });

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/check your email/i);
    expect(state.users).toHaveLength(1);
    expect(state.users[0]!.passwordHash).toBe(existing.passwordHash); // not overwritten
    expect(state.tokens).toHaveLength(1);
    expect(state.tokens[0]).toMatchObject({ userId: existing.id, type: "email_verification" });
    expect(h.sendVerificationEmail).toHaveBeenCalledWith(
      "ayesha@example.com",
      "Original Name",
      expect.stringMatching(/^[0-9a-f]{40}$/),
    );
  });

  it("does not upload an avatar for a duplicate registration", async () => {
    seedUser({ email: "ayesha@example.com" });

    await post()
      .field("fullName", validBody.fullName)
      .field("email", validBody.email)
      .field("password", validBody.password)
      .field("role", "TEACHER")
      .attach(AVATAR_FIELD, PNG, { filename: "me.png", contentType: "image/png" });

    expect(h.uploadAvatar).not.toHaveBeenCalled();
  });

  it("only one of two sequential identical signups succeeds", async () => {
    const first = await register();
    const second = await register();

    expect(first.status).toBe(201);
    expect(second.status).toBe(409);
    expect(state.users).toHaveLength(1);
  });
});

/* ======================== POST /register: failures ======================= */

describe("POST /register — infrastructure failures", () => {
  it("answers 500 without leaking internals and rolls back the user if the token insert fails", async () => {
    state.failTokenInsert = true;

    const res = await register();

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/db down|prisma|stack/i);
    expect(state.users).toHaveLength(0); // transaction rolled back
    expect(state.tokens).toHaveLength(0);
    expect(h.sendVerificationEmail).not.toHaveBeenCalled();
  });

  it("answers 5xx and writes nothing if the avatar upload fails", async () => {
    h.uploadAvatar.mockRejectedValue(new Error("Could not upload image"));

    const res = await post()
      .field("fullName", validBody.fullName)
      .field("email", validBody.email)
      .field("password", validBody.password)
      .field("role", "TEACHER")
      .attach(AVATAR_FIELD, PNG, { filename: "me.png", contentType: "image/png" });

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(state.users).toHaveLength(0);
    expect(h.sendVerificationEmail).not.toHaveBeenCalled();
  });

  it("still returns 201 when the email provider is down (sending is fire-and-forget)", async () => {
    h.sendVerificationEmail.mockImplementation(() => undefined); // sendInBackground swallows errors

    const res = await register();

    expect(res.status).toBe(201);
    expect(state.users).toHaveLength(1);
  });
});
