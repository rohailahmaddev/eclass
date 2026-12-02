import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  prisma: {
    user: { create: vi.fn(), findUnique: vi.fn() },
    authToken: { create: vi.fn() },
  },
}));
vi.mock("../../../db/prisma.ts", () => ({ prisma: h.prisma }));

import { getUserByEmailRepo, registerUserRepo, setAuthTokenRepo } from "../../../modules/auth/auth.repository.js";

const makeTx = () => ({
  user: { create: vi.fn(), findUnique: vi.fn() },
  authToken: { create: vi.fn() },
});

beforeEach(() => {
  vi.resetAllMocks();
});

describe("registerUserRepo", () => {
  const input = {
    fullName: "Ayesha Khan",
    email: "ayesha@example.com",
    passwordHash: "$2b$10$hash",
    role: "TEACHER" as const,
  };

  it("maps the domain input to DB columns", async () => {
    h.prisma.user.create.mockResolvedValue({ id: "u1" });

    await registerUserRepo({ ...input, avatarUrl: "https://cdn.test/a.webp" });

    expect(h.prisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          fullName: "Ayesha Khan",
          email: "ayesha@example.com",
          passwordHash: "$2b$10$hash",
          role: "TEACHER",
          avatarUrl: "https://cdn.test/a.webp",
        },
      }),
    );
  });

  it("defaults avatarUrl to null", async () => {
    h.prisma.user.create.mockResolvedValue({ id: "u1" });

    await registerUserRepo(input);

    expect(h.prisma.user.create.mock.calls[0]![0].data.avatarUrl).toBeNull();
  });

  it("selects only public fields so the password hash can never leak", async () => {
    h.prisma.user.create.mockResolvedValue({ id: "u1" });

    await registerUserRepo(input);

    const { select } = h.prisma.user.create.mock.calls[0]![0];
    expect(select).toEqual({ id: true, email: true, fullName: true, role: true });
    expect(select).not.toHaveProperty("password");
  });

  it("returns what the database returns", async () => {
    const row = { id: "u1", email: input.email, fullName: input.fullName, role: "TEACHER" };
    h.prisma.user.create.mockResolvedValue(row);

    await expect(registerUserRepo(input)).resolves.toBe(row);
  });

  it("uses the transaction client when one is supplied", async () => {
    const tx = makeTx();
    tx.user.create.mockResolvedValue({ id: "u1" });

    await registerUserRepo(input, tx as never);

    expect(tx.user.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.user.create).not.toHaveBeenCalled();
  });

  it("propagates database errors untouched (e.g. unique violations)", async () => {
    const err = Object.assign(new Error("Unique constraint"), { code: "P2002" });
    h.prisma.user.create.mockRejectedValue(err);

    await expect(registerUserRepo(input)).rejects.toBe(err);
  });
});

describe("getUserByEmailRepo", () => {
  it("looks the user up by unique email", async () => {
    h.prisma.user.findUnique.mockResolvedValue(null);

    await expect(getUserByEmailRepo("a@example.com")).resolves.toBeNull();
    expect(h.prisma.user.findUnique).toHaveBeenCalledWith({ where: { email: "a@example.com" } });
  });
});

describe("setAuthTokenRepo", () => {
  const expiry = new Date("2026-01-01T00:20:00Z");
  const input = {
    userId: "u1",
    type: "email_verification" as const,
    hashedToken: "hashed",
    tokenExpiry: expiry,
  };

  it("stores only the hashed token, mapped to DB columns", async () => {
    h.prisma.authToken.create.mockResolvedValue({ id: "t1" });

    await setAuthTokenRepo(input);

    expect(h.prisma.authToken.create).toHaveBeenCalledWith({
      data: { userId: "u1", type: "email_verification", tokenHash: "hashed", expiresAt: expiry },
    });
  });

  it("uses the transaction client when one is supplied", async () => {
    const tx = makeTx();
    tx.authToken.create.mockResolvedValue({ id: "t1" });

    await setAuthTokenRepo(input, tx as never);

    expect(tx.authToken.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.authToken.create).not.toHaveBeenCalled();
  });
});
