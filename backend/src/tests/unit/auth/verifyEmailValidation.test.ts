import { describe, it, expect } from "vitest";
import { verifyEmailSchema } from "../../../modules/auth/auth.validations";

const VALID = "a".repeat(32) + "0123456789abcdef0123456789abcdef";

describe("verifyEmailSchema", () => {
  it("accepts a 64-char hex token", () => {
    const r = verifyEmailSchema.safeParse({ token: VALID });
    expect(r.success).toBe(true);
  });

  it("normalises uppercase hex to lowercase", () => {
    const r = verifyEmailSchema.safeParse({ token: VALID.toUpperCase() });
    expect(r.success && r.data.token).toBe(VALID);
  });

  it("trims surrounding whitespace before validating", () => {
    const r = verifyEmailSchema.safeParse({ token: `  ${VALID}  ` });
    expect(r.success && r.data.token).toBe(VALID);
  });

  it.each([
    ["missing", {}],
    ["undefined", { token: undefined }],
    ["null", { token: null }],
    ["empty string", { token: "" }],
    ["whitespace only", { token: "     " }],
    ["63 chars", { token: VALID.slice(0, 63) }],
    ["65 chars", { token: VALID + "a" }],
    ["non-hex chars (g)", { token: "g".repeat(64) }],
    ["number", { token: 123 }],
    ["array", { token: [VALID] }],
    ["object", { token: { $ne: "" } }],
    ["SQL injection", { token: "' OR '1'='1' --" + "a".repeat(50) }],
    ["XSS payload", { token: "<script>alert(1)</script>".padEnd(64, "a") }],
    ["path traversal", { token: "../".repeat(21) + "a" }],
    ["null byte", { token: VALID.slice(0, 63) + "\0" }],
  ])("rejects %s", (_label, input) => {
    expect(verifyEmailSchema.safeParse(input).success).toBe(false);
  });

  it("rejects unexpected extra params (strict)", () => {
    const r = verifyEmailSchema.safeParse({ token: VALID, role: "admin" });
    expect(r.success).toBe(false);
  });
});
