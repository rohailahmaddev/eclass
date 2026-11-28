import { describe, expect, it } from "vitest";
import { registerUserSchema } from "../../../modules/auth/auth.validations.js";

const valid = {
  fullName: "Ayesha Khan",
  email: "ayesha@example.com",
  password: "Passw0rd!", // 9 chars, 1 uppercase, 1 special
  role: "TEACHER",
};

const parse = (overrides: Record<string, unknown> = {}) =>
  registerUserSchema.safeParse({ ...valid, ...overrides });

const failedPaths = (input: Record<string, unknown>) => {
  const result = registerUserSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((i) => i.path.join("."));
};

describe("registerUserSchema", () => {
  it("accepts a valid teacher registration", () => {
    const result = parse();
    expect(result.success).toBe(true);
  });

  /* ------------------------- role: teacher only -------------------------- */
  describe("role (only TEACHER may self-register)", () => {
    it("accepts exactly TEACHER", () => {
      expect(parse({ role: "TEACHER" }).success).toBe(true);
    });

    it("exposes TEACHER as the only allowed role", () => {
      expect(registerUserSchema.shape.role.options).toEqual(["TEACHER"]);
    });

    it.each([
      ["ADMIN", "ADMIN"],
      ["lowercase admin", "admin"],
      ["mixed-case Admin", "Admin"],
      ["STUDENT", "STUDENT"],
      ["lowercase teacher", "teacher"],
      ["Teacher", "Teacher"],
      ["TEACHER with trailing space", "TEACHER "],
      ["TEACHER with leading space", " TEACHER"],
      ["empty string", ""],
      ["null", null],
      ["a number", 1],
      ["a boolean", true],
      ["an array containing TEACHER", ["TEACHER"]],
      ["an array containing ADMIN", ["TEACHER", "ADMIN"]],
      ["an object", { role: "ADMIN" }],
    ])("rejects role = %s", (_label, role) => {
      const result = parse({ role });
      expect(result.success).toBe(false);
      expect(failedPaths({ ...valid, role })).toContain("role");
    });

    it("rejects a missing role (no silent default)", () => {
      const { role: _omit, ...withoutRole } = valid;
      expect(failedPaths(withoutRole)).toContain("role");
    });
  });

  /* ---------------------------- mass assignment -------------------------- */
  describe("unknown fields", () => {
    it("strips privilege-escalation fields from the parsed output", () => {
      const result = parse({
        isAdmin: true,
        emailVerifiedAt: "2020-01-01T00:00:00Z",
        id: "custom-id",
        passwordHash: "x",
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(Object.keys(result.data).sort()).toEqual(["email", "fullName", "password", "role"]);
      }
    });
  });

  /* ------------------------------ fullName ------------------------------- */
  describe("fullName", () => {
    it("trims surrounding whitespace", () => {
      const result = parse({ fullName: "   Ayesha Khan   " });
      expect(result.success && result.data.fullName).toBe("Ayesha Khan");
    });

    it.each([
      [1, false],
      [2, true],
      [100, true],
      [101, false],
    ])("length %i valid=%s", (length, expected) => {
      expect(parse({ fullName: "a".repeat(length) }).success).toBe(expected);
    });

    it("rejects whitespace-only names (trimmed to empty)", () => {
      expect(parse({ fullName: "     " }).success).toBe(false);
    });

    it.each([undefined, null, 123, ["Ayesha"]])("rejects non-string %j", (fullName) => {
      expect(parse({ fullName }).success).toBe(false);
    });
  });

  /* -------------------------------- email -------------------------------- */
  describe("email", () => {
    it("trims and lowercases so duplicates can't hide behind casing", () => {
      const result = parse({ email: "  Ayesha.Khan@Example.COM  " });
      expect(result.success && result.data.email).toBe("ayesha.khan@example.com");
    });

    it.each(["", "plainaddress", "@example.com", "a@", "a b@example.com", "a@@example.com"])(
      "rejects invalid address %j",
      (email) => {
        expect(parse({ email }).success).toBe(false);
      },
    );

    it.each([undefined, null, 42])("rejects non-string %j", (email) => {
      expect(parse({ email }).success).toBe(false);
    });
  });

  /* ------------------------------- password ------------------------------ */
  describe("password", () => {
    it.each([
      ["8 chars (minimum)", "Passw0r!", true],
      ["10 chars (maximum)", "Passw0rd!!", true],
      ["7 chars", "Passw0!", false],
      ["11 chars", "Passw0rd!!!", false],
      ["no uppercase letter", "passw0rd!", false],
      ["no special character", "Passw0rdd", false],
      ["only letters and special", "Password!", true],
    ])("%s -> valid=%s", (_label, password, expected) => {
      expect(parse({ password }).success).toBe(expected);
    });

    it("reports the failing rule on the password field", () => {
      expect(failedPaths({ ...valid, password: "short" })).toContain("password");
    });

    it.each([undefined, null, 12345678, ["Passw0rd!"]])("rejects non-string %j", (password) => {
      expect(parse({ password }).success).toBe(false);
    });

    it("trims the password (so ' Passw0rd! ' and 'Passw0rd!' are the same credential)", () => {
      const result = parse({ password: "  Passw0rd!  " });
      expect(result.success && result.data.password).toBe("Passw0rd!");
    });

    // Documents the current policy. 10 is an unusually low cap (bcrypt allows 72 bytes) and
    // blocks passphrases; if that limit is a typo, update the schema and flip these two.
    it("currently caps passwords at 10 characters", () => {
      expect(parse({ password: "Passw0rd!!" }).success).toBe(true);
      expect(parse({ password: "Passw0rd!!!" }).success).toBe(false);
    });
  });

  it("reports every problem at once, not just the first", () => {
    const paths = failedPaths({ fullName: "a", email: "nope", password: "x", role: "ADMIN" });
    expect(paths).toEqual(expect.arrayContaining(["fullName", "email", "password", "role"]));
  });

  it("rejects non-object payloads", () => {
    for (const input of [null, undefined, "TEACHER", 42, []]) {
      expect(registerUserSchema.safeParse(input).success).toBe(false);
    }
  });
});
