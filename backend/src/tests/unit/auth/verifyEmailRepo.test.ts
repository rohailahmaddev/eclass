import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    authToken: { findFirst: vi.fn(), deleteMany: vi.fn() },
    user: { update: vi.fn() },
  },
}));

vi.mock("../../../db/prisma", () => ({ prisma: prismaMock, default: prismaMock }));
vi.mock("../../../logger/logger", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { createLogger: () => l, logger: l, default: l };
});

import {
  findEmailVerificationTokenRepo,
  consumeAuthTokenRepo,
  updateUserByIdRepo,
} from "../../../modules/auth/auth.repository";

const makeTx = () => ({
  authToken: { findFirst: vi.fn(), deleteMany: vi.fn() },
  user: { update: vi.fn() },
});

describe("findEmailVerificationTokenRepo", () => {
  const NOW = new Date("2026-12-03T10:00:00.000Z");
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
  });
  afterEach(() => vi.useRealTimers());

  it("filters by hash, type email_verification and non-expired; selects id + userId only", async () => {
    const tx = makeTx();
    tx.authToken.findFirst.mockResolvedValue({ id: "t1", userId: "u1" });

    const result = await findEmailVerificationTokenRepo("hash123", tx as any);

    expect(result).toEqual({ id: "t1", userId: "u1" });
    expect(tx.authToken.findFirst).toHaveBeenCalledWith({
      where: { tokenHash: "hash123", type: "email_verification", expiresAt: { gt: NOW } },
      select: { id: true, userId: true },
    });
  });

  it("returns null when nothing matches", async () => {
    const tx = makeTx();
    tx.authToken.findFirst.mockResolvedValue(null);
    expect(await findEmailVerificationTokenRepo("nope", tx as any)).toBeNull();
  });

  it("uses the global prisma client when no tx is given", async () => {
    prismaMock.authToken.findFirst.mockResolvedValue(null);
    await findEmailVerificationTokenRepo("h");
    expect(prismaMock.authToken.findFirst).toHaveBeenCalledTimes(1);
  });

  it("propagates database errors", async () => {
    const tx = makeTx();
    tx.authToken.findFirst.mockRejectedValue(new Error("connection lost"));
    await expect(findEmailVerificationTokenRepo("h", tx as any)).rejects.toThrow("connection lost");
  });
});

describe("consumeAuthTokenRepo", () => {
  beforeEach(() => vi.clearAllMocks());

  it("deletes exactly by token id and returns { count }", async () => {
    const tx = makeTx();
    tx.authToken.deleteMany.mockResolvedValue({ count: 1 });

    const result = await consumeAuthTokenRepo("t1", tx as any);

    expect(result).toEqual({ count: 1 });
    expect(tx.authToken.deleteMany).toHaveBeenCalledWith({ where: { id: "t1" } });
  });

  it("returns count 0 when the token was already consumed", async () => {
    const tx = makeTx();
    tx.authToken.deleteMany.mockResolvedValue({ count: 0 });
    expect(await consumeAuthTokenRepo("t1", tx as any)).toEqual({ count: 0 });
  });

  it("propagates database errors", async () => {
    const tx = makeTx();
    tx.authToken.deleteMany.mockRejectedValue(new Error("deadlock"));
    await expect(consumeAuthTokenRepo("t1", tx as any)).rejects.toThrow("deadlock");
  });
});

describe("updateUserByIdRepo", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sets only emailVerifiedAt for the given user and selects non-sensitive columns", async () => {
    const tx = makeTx();
    const when = new Date();
    tx.user.update.mockResolvedValue({ id: "u1" });

    await updateUserByIdRepo({ id: "u1", emailVerifiedAt: when }, tx as any);

    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { emailVerifiedAt: when },
      select: { id: true, email: true, fullName: true, role: true },
    });
  });

  it("never selects passwordHash", async () => {
    const tx = makeTx();
    tx.user.update.mockResolvedValue({});
    await updateUserByIdRepo({ id: "u1", emailVerifiedAt: new Date() }, tx as any);
    const { select } = tx.user.update.mock.calls[0][0];
    expect(select).not.toHaveProperty("passwordHash");
  });

  it("ignores extra fields (mass assignment)", async () => {
    const tx = makeTx();
    tx.user.update.mockResolvedValue({});
    await updateUserByIdRepo(
      { id: "u1", emailVerifiedAt: new Date(), role: "admin" } as any,
      tx as any,
    );
    expect(Object.keys(tx.user.update.mock.calls[0][0].data)).toEqual(["emailVerifiedAt"]);
  });

  it("propagates Prisma errors such as P2025", async () => {
    const tx = makeTx();
    tx.user.update.mockRejectedValue(Object.assign(new Error("not found"), { code: "P2025" }));
    await expect(
      updateUserByIdRepo({ id: "ghost", emailVerifiedAt: new Date() }, tx as any),
    ).rejects.toMatchObject({ code: "P2025" });
  });
});
