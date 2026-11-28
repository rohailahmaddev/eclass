import { beforeEach, describe, expect, it, vi } from "vitest";

/* ------------------------------- mocks ---------------------------------- */

const h = vi.hoisted(() => ({
  getUserByEmailRepo: vi.fn(),
  registerUserRepo: vi.fn(),
  setAuthTokenRepo: vi.fn(),
  getTemporaryToken: vi.fn(),
  hashPassword: vi.fn(),
  uploadAvatar: vi.fn(),
  deleteImage: vi.fn(),
  sendVerificationEmail: vi.fn(),
  transaction: vi.fn(),
  tx: { __tx: true },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../../modules/auth/auth.repository.js", () => ({
  getUserByEmailRepo: h.getUserByEmailRepo,
  registerUserRepo: h.registerUserRepo,
  setAuthTokenRepo: h.setAuthTokenRepo,
}));
vi.mock("../../../modules/auth/auth.utils.js", () => ({
  getTemporaryToken: h.getTemporaryToken,
  hashPassword: h.hashPassword,
}));
vi.mock("../../../integrations/cloudinary/cloudinary.services.js", () => ({
  uploadAvatar: h.uploadAvatar,
  deleteImage: h.deleteImage,
}));
vi.mock("../../../integrations/email/email.services.js", () => ({
  sendVerificationEmail: h.sendVerificationEmail,
}));
vi.mock("../../../db/prisma.js", () => ({ prisma: { $transaction: h.transaction } }));
vi.mock("../../../logger/logger.js", () => ({ createLogger: () => h.logger }));

import { ApiError } from "../../../error/apiError.js";
import { registerUserService } from "../../../modules/auth/auth.services.js";

/* ------------------------------- helpers -------------------------------- */

const expiry = new Date("2026-01-01T00:20:00Z");
const input = {
  fullName: "Ayesha Khan",
  email: "ayesha@example.com",
  password: "Passw0rd!",
  role: "TEACHER" as const,
  fileBuffer: undefined as Buffer | undefined,
};
const createdUser = { id: "u_new", fullName: "Ayesha Khan", email: "ayesha@example.com", role: "TEACHER" };

const statusOf = (e: unknown) =>
  (e as { statusCode?: number; status?: number }).statusCode ?? (e as { status?: number }).status;

const run = (overrides: Partial<typeof input> = {}) =>
  registerUserService({ ...input, ...overrides });

const caught = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);

beforeEach(() => {
  vi.resetAllMocks();
  h.getUserByEmailRepo.mockResolvedValue(null);
  h.getTemporaryToken.mockReturnValue({
    unHashedToken: "raw-token",
    hashedToken: "hashed-token",
    tokenExpiry: expiry,
  });
  h.hashPassword.mockResolvedValue("bcrypt-hash");
  h.registerUserRepo.mockResolvedValue(createdUser);
  h.setAuthTokenRepo.mockResolvedValue({});
  h.transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb(h.tx));
});

/* ------------------------------ new account ------------------------------ */

describe("registerUserService — new teacher", () => {
  it("returns the public user created by the repository", async () => {
    await expect(run()).resolves.toBe(createdUser);
  });

  it("checks for an existing account by email first", async () => {
    await run();
    expect(h.getUserByEmailRepo).toHaveBeenCalledWith("ayesha@example.com");
  });

  it("stores a hash of the password, never the plaintext", async () => {
    await run();

    expect(h.hashPassword).toHaveBeenCalledWith("Passw0rd!");
    const payload = h.registerUserRepo.mock.calls[0]![0];
    expect(payload.passwordHash).toBe("bcrypt-hash");
    expect(JSON.stringify(payload)).not.toContain("Passw0rd!");
  });

  it("creates the user with exactly the TEACHER role and no avatar by default", async () => {
    await run();

    expect(h.registerUserRepo).toHaveBeenCalledWith(
      {
        fullName: "Ayesha Khan",
        email: "ayesha@example.com",
        passwordHash: "bcrypt-hash",
        role: "TEACHER",
        avatarUrl: null,
      },
      h.tx,
    );
  });

  it("creates the user and verification token atomically in one transaction", async () => {
    await run();

    expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(h.registerUserRepo.mock.calls[0]![1]).toBe(h.tx);
    expect(h.setAuthTokenRepo).toHaveBeenCalledWith(
      {
        userId: "u_new",
        type: "email_verification",
        hashedToken: "hashed-token",
        tokenExpiry: expiry,
      },
      h.tx,
    );
  });

  it("persists only the hashed token and emails only the raw one", async () => {
    await run();

    const stored = JSON.stringify(h.setAuthTokenRepo.mock.calls[0]![0]);
    expect(stored).not.toContain("raw-token");
    expect(h.sendVerificationEmail).toHaveBeenCalledWith(
      "ayesha@example.com",
      "Ayesha Khan",
      "raw-token",
    );
  });

  it("sends the verification email only after the transaction commits", async () => {
    const order: string[] = [];
    h.transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => {
      const result = await cb(h.tx);
      order.push("commit");
      return result;
    });
    h.sendVerificationEmail.mockImplementation(() => order.push("email"));

    await run();

    expect(order).toEqual(["commit", "email"]);
  });

  describe("avatar", () => {
    it("skips the upload when no file is provided", async () => {
      await run();
      expect(h.uploadAvatar).not.toHaveBeenCalled();
    });

    it("uploads the file and stores the resulting URL", async () => {
      const fileBuffer = Buffer.from("png-bytes");
      h.uploadAvatar.mockResolvedValue({ publicId: "eclass/avatars/x", url: "https://cdn.test/x.webp" });

      await run({ fileBuffer });

      expect(h.uploadAvatar).toHaveBeenCalledWith(fileBuffer);
      expect(h.registerUserRepo.mock.calls[0]![0].avatarUrl).toBe("https://cdn.test/x.webp");
    });

    it("aborts without touching the DB or sending email if the upload fails", async () => {
      const storageError = new Error("Could not upload image");
      h.uploadAvatar.mockRejectedValue(storageError);

      await expect(run({ fileBuffer: Buffer.from("x") })).rejects.toBe(storageError);

      expect(h.transaction).not.toHaveBeenCalled();
      expect(h.sendVerificationEmail).not.toHaveBeenCalled();
    });
  });

  describe("database failure", () => {
    it("returns a generic 500 ApiError and sends no email when the transaction fails", async () => {
      h.transaction.mockRejectedValue(new Error("connection lost"));

      const err = await caught(run());

      expect(err).toBeInstanceOf(ApiError);
      expect(statusOf(err)).toBe(500);
      expect((err as Error).message).toBe("Something went wrong.");
      expect((err as Error).message).not.toContain("connection lost");
      expect(h.sendVerificationEmail).not.toHaveBeenCalled();
    });

    it("fails the whole registration if the token insert fails inside the transaction", async () => {
      h.setAuthTokenRepo.mockRejectedValue(new Error("token insert failed"));

      const err = await caught(run());

      expect(statusOf(err)).toBe(500);
      expect(h.sendVerificationEmail).not.toHaveBeenCalled();
    });

    // KNOWN GAP: two concurrent signups with the same email both pass the pre-check; the loser
    // hits the unique index (Prisma P2002) and gets a 500 instead of the 409 users would expect.
    it.fails("maps a unique-email race (P2002) to 409 instead of 500", async () => {
      h.transaction.mockRejectedValue(Object.assign(new Error("Unique constraint"), { code: "P2002" }));

      expect(statusOf(await caught(run()))).toBe(409);
    });

    // KNOWN GAP: the avatar is uploaded before the DB write and never removed if the write fails,
    // leaving an orphaned file in Cloudinary.
    it.fails("deletes the uploaded avatar when the DB write fails", async () => {
      h.uploadAvatar.mockResolvedValue({ publicId: "eclass/avatars/x", url: "https://cdn.test/x.webp" });
      h.transaction.mockRejectedValue(new Error("db down"));

      await caught(run({ fileBuffer: Buffer.from("x") }));

      expect(h.deleteImage).toHaveBeenCalledWith("eclass/avatars/x");
    });
  });
});

/* --------------------------- existing: verified -------------------------- */

describe("registerUserService — email already registered and verified", () => {
  beforeEach(() => {
    h.getUserByEmailRepo.mockResolvedValue({
      id: "u_old",
      email: "ayesha@example.com",
      fullName: "Ayesha Khan",
      emailVerifiedAt: new Date("2025-06-01T00:00:00Z"),
    });
  });

  it("rejects with 409 and tells the user to log in", async () => {
    const err = await caught(run());

    expect(err).toBeInstanceOf(ApiError);
    expect(statusOf(err)).toBe(409);
    expect((err as Error).message).toBe("User already exist. Please login.");
  });

  it("has no side effects: no upload, hash, token, transaction or email", async () => {
    await caught(run({ fileBuffer: Buffer.from("x") }));

    expect(h.uploadAvatar).not.toHaveBeenCalled();
    expect(h.hashPassword).not.toHaveBeenCalled();
    expect(h.setAuthTokenRepo).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.sendVerificationEmail).not.toHaveBeenCalled();
  });
});

/* -------------------------- existing: unverified ------------------------- */

describe("registerUserService — email registered but not yet verified", () => {
  const unverified = {
    id: "u_old",
    email: "ayesha@example.com",
    fullName: "Ayesha (original)",
    emailVerifiedAt: null,
  };

  beforeEach(() => {
    h.getUserByEmailRepo.mockResolvedValue(unverified);
  });

  it("issues a fresh verification token for the existing account", async () => {
    await caught(run());

    expect(h.setAuthTokenRepo).toHaveBeenCalledWith({
      userId: "u_old",
      type: "email_verification",
      hashedToken: "hashed-token",
      tokenExpiry: expiry,
    });
  });

  it("re-sends the email to the stored address/name, then answers 409", async () => {
    const err = await caught(run({ fullName: "Someone Else" }));

    expect(h.sendVerificationEmail).toHaveBeenCalledWith(
      "ayesha@example.com",
      "Ayesha (original)",
      "raw-token",
    );
    expect(statusOf(err)).toBe(409);
    expect((err as Error).message).toContain("check your email");
  });

  it("does not create another user, upload a file, or overwrite the stored password", async () => {
    await caught(run({ fileBuffer: Buffer.from("x"), password: "Attacker1!" }));

    expect(h.registerUserRepo).not.toHaveBeenCalled();
    expect(h.uploadAvatar).not.toHaveBeenCalled();
    expect(h.hashPassword).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it("returns 500 and sends nothing if the token can't be stored", async () => {
    h.setAuthTokenRepo.mockRejectedValue(new Error("db down"));

    const err = await caught(run());

    expect(statusOf(err)).toBe(500);
    expect(h.sendVerificationEmail).not.toHaveBeenCalled();
  });
});
