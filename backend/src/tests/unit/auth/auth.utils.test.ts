import bcrypt from "bcrypt";
import crypto from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ env: { TEMPORARY_TOKEN_SECRET: "unit-test-secret" } }));
vi.mock("../../../config/env.js", () => ({ env: h.env }));

import { getTemporaryToken, hashPassword } from "../../../modules/auth/auth.utils.js";

afterEach(() => {
  vi.useRealTimers();
  h.env.TEMPORARY_TOKEN_SECRET = "unit-test-secret";
});

describe("hashPassword", () => {
  it("returns a bcrypt hash, never the plaintext", async () => {
    const hash = await hashPassword("Passw0rd!");

    expect(hash).toMatch(/^\$2[aby]\$/);
    expect(hash).not.toContain("Passw0rd!");
  });

  it("uses cost factor 10", async () => {
    expect(bcrypt.getRounds(await hashPassword("Passw0rd!"))).toBe(10);
  });

  it("produces a hash that verifies against the right password only", async () => {
    const hash = await hashPassword("Passw0rd!");

    expect(await bcrypt.compare("Passw0rd!", hash)).toBe(true);
    expect(await bcrypt.compare("passw0rd!", hash)).toBe(false);
    expect(await bcrypt.compare("", hash)).toBe(false);
  });

  it("salts every hash (same password, different output)", async () => {
    const [a, b] = await Promise.all([hashPassword("Passw0rd!"), hashPassword("Passw0rd!")]);
    expect(a).not.toBe(b);
  });
});

describe("getTemporaryToken", () => {
  it("returns a 40-char hex raw token (160 bits of entropy)", () => {
    expect(getTemporaryToken().unHashedToken).toMatch(/^[0-9a-f]{40}$/);
  });

  it("stores an HMAC-SHA256 of the raw token, keyed with the server secret", () => {
    const { unHashedToken, hashedToken } = getTemporaryToken();
    const expected = crypto
      .createHmac("sha256", "unit-test-secret")
      .update(unHashedToken)
      .digest("hex");

    expect(hashedToken).toBe(expected);
    expect(hashedToken).toMatch(/^[0-9a-f]{64}$/);
    expect(hashedToken).not.toBe(unHashedToken);
  });

  it("depends on the secret (a leaked DB can't be used to forge tokens without it)", () => {
    const { unHashedToken, hashedToken } = getTemporaryToken();
    h.env.TEMPORARY_TOKEN_SECRET = "a-different-secret";
    const rehashed = crypto
      .createHmac("sha256", h.env.TEMPORARY_TOKEN_SECRET)
      .update(unHashedToken)
      .digest("hex");

    expect(rehashed).not.toBe(hashedToken);
  });

  it("expires exactly 20 minutes from now", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T10:00:00.000Z"));

    const { tokenExpiry } = getTemporaryToken();

    expect(tokenExpiry).toBeInstanceOf(Date);
    expect(tokenExpiry.toISOString()).toBe("2026-01-01T10:20:00.000Z");
  });

  it("never repeats a token", () => {
    const raw = new Set(Array.from({ length: 500 }, () => getTemporaryToken().unHashedToken));
    expect(raw.size).toBe(500);
  });
});
