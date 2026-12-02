import { describe, expect, it } from "vitest";
import { EmailError } from "../../../integrations/email/email.error.js";

describe("EmailError", () => {
  it("is an Error with a stable name (safe for logs and instanceof checks)", () => {
    const err = new EmailError("boom");

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(EmailError);
    expect(err.name).toBe("EmailError");
    expect(err.message).toBe("boom");
  });

  it("preserves the underlying cause for debugging", () => {
    const cause = new Error("ECONNRESET");
    const err = new EmailError("Could not send email", { cause });

    expect(err.cause).toBe(cause);
  });

  it("has no cause when none is given", () => {
    expect(new EmailError("x").cause).toBeUndefined();
  });

  it("keeps a stack trace", () => {
    expect(new EmailError("x").stack).toContain("EmailError");
  });
});
