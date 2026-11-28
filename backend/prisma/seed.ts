/**
 * Admin bootstrap. ADMIN accounts cannot be created through the public API
 * (the /register route only accepts TEACHER); they are created here, by an
 * operator with access to the server and its environment.
 *
 * Usage:  ADMIN_EMAIL=you@school.com ADMIN_PASSWORD='long-passphrase' tsx src/modules/auth/admin.seed.ts
 *
 * Adjust the import paths / column names below to match your project.
 */
import { pathToFileURL } from "node:url";
import { z } from "zod";

export type SeedDb = {
  user: {
    findUnique(args: { where: { email: string } }): Promise<{ id: string; role: string } | null>;
    create(args: { data: Record<string, unknown>; select?: Record<string, boolean> }): Promise<{
      id: string;
      email: string;
      role: string;
    }>;
  };
};

export type SeedAdminOptions = {
  db: SeedDb;
  hash: (password: string) => Promise<string>;
  email?: string;
  password?: string;
  fullName?: string;
  now?: () => Date;
};

export type SeedAdminResult = { status: "created" | "exists"; id: string; email: string };

const seedConfigSchema = z.object({
  email: z.string({ message: "ADMIN_EMAIL is required" }).trim().toLowerCase().email("ADMIN_EMAIL is not a valid email"),
  password: z
    .string({ message: "ADMIN_PASSWORD is required" })
    .min(12, "ADMIN_PASSWORD must be at least 12 characters")
    .max(72, "ADMIN_PASSWORD must not exceed 72 characters (bcrypt limit)"),
  fullName: z.string().trim().min(2).max(100),
});

export const seedAdmin = async ({
  db,
  hash,
  email,
  password,
  fullName = "System Admin",
  now = () => new Date(),
}: SeedAdminOptions): Promise<SeedAdminResult> => {
  const parsed = seedConfigSchema.safeParse({ email, password, fullName });
  if (!parsed.success) {
    // Messages never echo the password value.
    throw new Error(`Invalid admin seed config: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  const config = parsed.data;

  const existing = await db.user.findUnique({ where: { email: config.email } });
  if (existing) {
    if (existing.role !== "ADMIN") {
      throw new Error(`Refusing to seed: ${config.email} already exists with role ${existing.role}`);
    }
    return { status: "exists", id: existing.id, email: config.email };
  }

  const created = await db.user.create({
    data: {
      fullName: config.fullName,
      email: config.email,
      passwordHash: await hash(config.password),
      role: "ADMIN",
      emailVerifiedAt: now(), // operator-provisioned: no email round-trip needed
      avatarUrl: null,
    },
    select: { id: true, email: true, role: true },
  });

  return { status: "created", id: created.id, email: created.email };
};

/* ------------------------------- CLI runner ------------------------------ */

const main = async () => {
  const { prisma } = await import("../src/db/prisma.js");
  const { hashPassword } = await import("../src/modules/auth/auth.utils.js");
  try {
    const result = await seedAdmin({
      db: prisma as unknown as SeedDb,
      hash: hashPassword,
      email: process.env.ADMIN_EMAIL,
      password: process.env.ADMIN_PASSWORD,
      fullName: process.env.ADMIN_FULL_NAME,
    });
    console.log(`Admin ${result.status}: ${result.email}`);
  } finally {
    await prisma.$disconnect();
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
