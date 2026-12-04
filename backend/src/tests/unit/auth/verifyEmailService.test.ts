import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";

const { txMock, prismaMock, loggerMock } = vi.hoisted(() => ({
  txMock: { __tx: true },
  prismaMock: { $transaction: vi.fn() },
  loggerMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../../db/prisma", () => ({ prisma: prismaMock, default: prismaMock }));
// Project exports createLogger(name); other modules in the import chain call it at load time.
vi.mock("../../../logger/logger", () => ({
  createLogger: () => loggerMock,
  logger: loggerMock,
  default: loggerMock,
}));
vi.mock("../../../modules/auth/auth.repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../modules/auth/auth.repository")>()),
  findEmailVerificationTokenRepo: vi.fn(),
  consumeAuthTokenRepo: vi.fn(),
  updateUserByIdRepo: vi.fn(),
}));

import { verifyEmailService } from "../../../modules/auth/auth.services";
import {
  findEmailVerificationTokenRepo,
  consumeAuthTokenRepo,
  updateUserByIdRepo,
} from "../../../modules/auth/auth.repository";
import { ApiError } from "../../../error/apiError";
import { Prisma } from "../../../generated/prisma/client"; // must be the same module the service imports

const RAW = "ab".repeat(32);
const EXPECTED_HASH = createHash("sha256").update(RAW).digest("hex"); // real hashToken is NOT mocked
const user = { id: "u1", email: "a@b.com", fullName: "A B", role: "student" };

const run = () => verifyEmailService({ token: RAW });
const catchErr = async () => run().then(() => null, (e) => e);

describe("verifyEmailService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(txMock));
    vi.mocked(findEmailVerificationTokenRepo).mockResolvedValue({ id: "t1", userId: "u1" } as never);
    vi.mocked(consumeAuthTokenRepo).mockResolvedValue({ count: 1 } as never);
    vi.mocked(updateUserByIdRepo).mockResolvedValue(user as never);
  });

  describe("success", () => {
    it("returns the user produced by the update", async () => {
      await expect(run()).resolves.toBe(user);
    });

    it("looks up the sha256 of the token (never the raw token) inside the transaction", async () => {
      await run();
      expect(findEmailVerificationTokenRepo).toHaveBeenCalledWith(EXPECTED_HASH, txMock);
      expect(vi.mocked(findEmailVerificationTokenRepo).mock.calls[0][0]).not.toBe(RAW);
    });

    it("consumes the found token by id, then verifies the token owner, all on the tx client", async () => {
      const before = Date.now();
      await run();

      expect(consumeAuthTokenRepo).toHaveBeenCalledWith("t1", txMock);
      const [input, tx] = vi.mocked(updateUserByIdRepo).mock.calls[0];
      expect(input.id).toBe("u1");
      expect(input.emailVerifiedAt).toBeInstanceOf(Date);
      expect(input.emailVerifiedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(tx).toBe(txMock);
    });

    it("runs find -> consume -> update in that order", async () => {
      await run();
      const find = vi.mocked(findEmailVerificationTokenRepo).mock.invocationCallOrder[0];
      const consume = vi.mocked(consumeAuthTokenRepo).mock.invocationCallOrder[0];
      const update = vi.mocked(updateUserByIdRepo).mock.invocationCallOrder[0];
      expect(find).toBeLessThan(consume);
      expect(consume).toBeLessThan(update);
    });

    it("logs success with the user id only, and never the raw token or its hash", async () => {
      await run();
      expect(loggerMock.info).toHaveBeenCalledWith({ userId: "u1" }, "Email verified successfully.");
      const logged = JSON.stringify([
        loggerMock.info.mock.calls,
        loggerMock.warn.mock.calls,
        loggerMock.error.mock.calls,
      ]);
      expect(logged).not.toContain(RAW);
      expect(logged).not.toContain(EXPECTED_HASH);
    });
  });

  describe("invalid or expired token", () => {
    it("throws ApiError 400 when no token matches, and consumes/updates nothing", async () => {
      vi.mocked(findEmailVerificationTokenRepo).mockResolvedValue(null as never);

      const err = await catchErr();

      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ statusCode: 400, message: "Invalid or expired token." });
      expect(consumeAuthTokenRepo).not.toHaveBeenCalled();
      expect(updateUserByIdRepo).not.toHaveBeenCalled();
    });

    it("logs the rejection at warn, not error", async () => {
      vi.mocked(findEmailVerificationTokenRepo).mockResolvedValue(null as never);
      await catchErr();
      expect(loggerMock.warn).toHaveBeenCalledWith({ statusCode: 400 }, "Email verification rejected.");
      expect(loggerMock.error).not.toHaveBeenCalled();
    });
  });

  describe("single-use / race protection", () => {
    it.each([0, 2])("throws 400 and does not verify the user when consume count is %i", async (count) => {
      vi.mocked(consumeAuthTokenRepo).mockResolvedValue({ count } as never);

      const err = await catchErr();

      expect(err).toMatchObject({ statusCode: 400, message: "Invalid or expired token." });
      expect(updateUserByIdRepo).not.toHaveBeenCalled();
    });
  });

  describe("user deleted mid-flight (P2025)", () => {
    it("maps Prisma P2025 to a generic 400 ApiError", async () => {
      vi.mocked(updateUserByIdRepo).mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Record to update not found.", {
          code: "P2025",
          clientVersion: "test",
        }),
      );

      const err = await catchErr();

      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ statusCode: 400, message: "Invalid or expired token." });
      expect(loggerMock.warn).toHaveBeenCalled();
      expect(loggerMock.error).not.toHaveBeenCalled();
    });

    it("does NOT map other Prisma known errors (e.g. P2002) to 400", async () => {
      vi.mocked(updateUserByIdRepo).mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Unique violation", {
          code: "P2002",
          clientVersion: "test",
        }),
      );
      await expect(run()).rejects.toMatchObject({ statusCode: 500 });
    });
  });

  describe("unexpected failures -> generic 500", () => {
    const secret = "connect ECONNREFUSED 10.0.0.5:5432 postgres://user:pw@db";

    it.each([
      ["find", () => vi.mocked(findEmailVerificationTokenRepo).mockRejectedValue(new Error(secret))],
      ["consume", () => vi.mocked(consumeAuthTokenRepo).mockRejectedValue(new Error(secret))],
      ["update", () => vi.mocked(updateUserByIdRepo).mockRejectedValue(new Error(secret))],
      ["$transaction", () => prismaMock.$transaction.mockRejectedValue(new Error(secret))],
    ])("%s failure returns 500 'Something went wrong.' without leaking the cause", async (_n, arrange) => {
      arrange();

      const err = await catchErr();

      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ statusCode: 500, message: "Something went wrong." });
      expect(String(err.message)).not.toContain("ECONNREFUSED");
      expect(loggerMock.error).toHaveBeenCalledTimes(1);
    });

    it("does not verify the user when consume fails", async () => {
      vi.mocked(consumeAuthTokenRepo).mockRejectedValue(new Error("boom"));
      await catchErr();
      expect(updateUserByIdRepo).not.toHaveBeenCalled();
    });

    it("re-throws an ApiError from a repo unchanged (same instance)", async () => {
      const original = new ApiError(503, "db busy");
      vi.mocked(findEmailVerificationTokenRepo).mockRejectedValue(original);
      await expect(run()).rejects.toBe(original);
    });
  });
});
