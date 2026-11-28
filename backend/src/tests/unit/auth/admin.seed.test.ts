import bcrypt from "bcrypt";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { seedAdmin, type SeedDb } from "../../../../prisma/seed.js";

const NOW = new Date("2026-03-01T09:00:00.000Z");
const PASSWORD = "correct-horse-battery";

type Row = { id: string; email: string; role: string; [k: string]: unknown };

const makeDb = (rows: Row[] = []) => {
  const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
    const row = { id: `u_${rows.length + 1}`, ...data } as Row;
    rows.push(row);
    return { id: row.id, email: row.email, role: row.role };
  });
  const findUnique = vi.fn(async ({ where }: { where: { email: string } }) => {
    const row = rows.find((r) => r.email === where.email);
    return row ? { id: row.id, role: row.role } : null;
  });
  return { rows, create, findUnique, db: { user: { create, findUnique } } as SeedDb };
};

const baseOpts = () => ({
  email: "admin@school.com",
  password: PASSWORD,
  now: () => NOW,
});

let hash: (password: string) => Promise<string>;
beforeEach(() => {
  hash = vi.fn(async (pw: string): Promise<string> => bcrypt.hash(pw, 4)); // low cost: fast tests
});

describe("seedAdmin", () => {
  describe("creating the admin", () => {
    it("creates exactly one ADMIN user", async () => {
      const { db, rows } = makeDb();

      const result = await seedAdmin({ db, hash, ...baseOpts() });

      expect(result).toMatchObject({ status: "created", email: "admin@school.com" });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ role: "ADMIN", email: "admin@school.com" });
    });

    it("stores a bcrypt hash, never the plaintext password", async () => {
      const { db, rows } = makeDb();

      await seedAdmin({ db, hash, ...baseOpts() });

      const stored = rows[0]!.passwordHash as string;
      expect(stored).not.toBe(PASSWORD);
      expect(stored).not.toContain(PASSWORD);
      expect(await bcrypt.compare(PASSWORD, stored)).toBe(true);
    });

    it("marks the admin as email-verified (no verification round-trip)", async () => {
      const { db, rows } = makeDb();

      await seedAdmin({ db, hash, ...baseOpts() });

      expect(rows[0]!.emailVerifiedAt).toEqual(NOW);
    });

    it("normalises the email to lowercase so it matches teacher/student lookups", async () => {
      const { db, rows } = makeDb();

      await seedAdmin({ db, hash, ...baseOpts(), email: "  Admin@School.COM " });

      expect(rows[0]!.email).toBe("admin@school.com");
    });

    it("uses a default display name unless one is given", async () => {
      const a = makeDb();
      await seedAdmin({ db: a.db, hash, ...baseOpts() });
      expect(a.rows[0]!.fullName).toBe("System Admin");

      const b = makeDb();
      await seedAdmin({ db: b.db, hash, ...baseOpts(), fullName: "Head Teacher" });
      expect(b.rows[0]!.fullName).toBe("Head Teacher");
    });

    it("never returns the password hash", async () => {
      const { db } = makeDb();

      const result = await seedAdmin({ db, hash, ...baseOpts() });

      expect(Object.keys(result).sort()).toEqual(["email", "id", "status"]);
    });
  });

  describe("idempotency and safety", () => {
    it("is safe to run repeatedly: a second run creates nothing", async () => {
      const { db, rows, create } = makeDb();

      await seedAdmin({ db, hash, ...baseOpts() });
      const second = await seedAdmin({ db, hash, ...baseOpts() });

      expect(second.status).toBe("exists");
      expect(rows).toHaveLength(1);
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("does not overwrite the existing admin's password on re-run", async () => {
      const { db, rows } = makeDb();
      await seedAdmin({ db, hash, ...baseOpts() });
      const original = rows[0]!.password;

      await seedAdmin({ db, hash, ...baseOpts(), password: "a-completely-new-password" });

      expect(rows[0]!.password).toBe(original);
    });

    it.each(["TEACHER", "STUDENT"])(
      "refuses to promote an existing %s account to ADMIN",
      async (role) => {
        const { db, rows, create } = makeDb([{ id: "u_1", email: "admin@school.com", role }]);

        await expect(seedAdmin({ db, hash, ...baseOpts() })).rejects.toThrow(/Refusing to seed/);

        expect(create).not.toHaveBeenCalled();
        expect(rows[0]!.role).toBe(role); // untouched
      },
    );
  });

  describe("config validation", () => {
    it.each([
      ["missing email", { email: undefined }, /ADMIN_EMAIL/],
      ["invalid email", { email: "not-an-email" }, /ADMIN_EMAIL/],
      ["missing password", { password: undefined }, /ADMIN_PASSWORD/],
      ["password shorter than 12", { password: "short-pass1" }, /at least 12/],
      ["password longer than bcrypt's 72 bytes", { password: "x".repeat(73) }, /72/],
    ])("rejects %s before touching the database", async (_label, override, message) => {
      const { db, create, findUnique } = makeDb();

      await expect(
        seedAdmin({ db, hash, ...baseOpts(), ...override } as Parameters<typeof seedAdmin>[0]),
      ).rejects.toThrow(message);

      expect(findUnique).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(hash).not.toHaveBeenCalled();
    });

    it("never echoes the password in an error message", async () => {
      const { db } = makeDb();
      const secret = "tiny";

      const err = await seedAdmin({ db, hash, ...baseOpts(), password: secret }).catch((e: Error) => e);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(secret);
    });
  });

  it("propagates database failures", async () => {
    const { db, create } = makeDb();
    create.mockRejectedValueOnce(new Error("connection refused"));

    await expect(seedAdmin({ db, hash, ...baseOpts() })).rejects.toThrow("connection refused");
  });
});
