import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* ------------------------------- mocks ---------------------------------- */

const h = vi.hoisted(() => ({
  send: vi.fn(),
  resendCtor: vi.fn(),
  env: {} as Record<string, string | undefined>,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: h.send };
    constructor(apiKey: string) {
      h.resendCtor(apiKey);
    }
  },
}));
vi.mock("../../../logger/logger.ts", () => ({ createLogger: () => h.logger }));
vi.mock("../../../config/env.js", () => ({ env: h.env }));

/* ------------------------------- helpers -------------------------------- */

const { send, logger } = h;

const content = { subject: "Hello", html: "<p>Hi</p>", text: "Hi" };
const ok = (id = "em_123") => ({ data: { id }, error: null });
const providerError = (statusCode: number | null, message = "provider said no") => ({
  data: null,
  error: { statusCode, message, name: "provider_error" },
});

/** Service reads env at import time, so each scenario loads a fresh module graph. */
async function loadService(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  for (const k of Object.keys(h.env)) delete h.env[k];
  Object.assign(h.env, { NODE_ENV: "test", RESEND_API_KEY: "re_test_key", ...env });
  const service = await import("../../../integrations/email/email.services.js");
  const { EmailError } = await import("../../../integrations/email/email.error.js");
  return { ...service, EmailError };
}

/** Attach a rejection handler immediately so fake-timer advances can't cause unhandled rejections. */
const settle = <T>(p: Promise<T>) =>
  p.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  );

const allLogs = () =>
  JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]);

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/* -------------------------------- sendEmail ------------------------------ */

describe("sendEmail", () => {
  describe("without an API key (local development)", () => {
    it("does not call the provider and does not throw", async () => {
      const { sendEmail } = await loadService({ RESEND_API_KEY: undefined });

      await expect(sendEmail("dev@example.com", content)).resolves.toBeUndefined();

      expect(h.resendCtor).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("logs the email with a masked recipient", async () => {
      const { sendEmail } = await loadService({ RESEND_API_KEY: undefined });

      await sendEmail("jonathan@example.com", content);

      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ to: "jo***@example.com", subject: "Hello", text: "Hi" }),
        expect.stringContaining("not sent"),
      );
      expect(allLogs()).not.toContain("jonathan@example.com");
    });
  });

  describe("happy path", () => {
    it("initialises Resend with the configured key", async () => {
      await loadService({ RESEND_API_KEY: "re_secret" });
      expect(h.resendCtor).toHaveBeenCalledWith("re_secret");
    });

    it("sends html + text with the configured sender", async () => {
      send.mockResolvedValueOnce(ok());
      const { sendEmail } = await loadService({ EMAIL_FROM: "Acme <no-reply@acme.com>" });

      await sendEmail("user@example.com", content);

      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({
        from: "Acme <no-reply@acme.com>",
        to: "user@example.com",
        subject: "Hello",
        html: "<p>Hi</p>",
        text: "Hi",
      });
    });

    it("falls back to the dev sender when EMAIL_FROM is unset", async () => {
      send.mockResolvedValueOnce(ok());
      const { sendEmail } = await loadService({ EMAIL_FROM: undefined });

      await sendEmail("user@example.com", content);

      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ from: "eClass <onboarding@resend.dev>" }),
      );
    });

    it("logs success with the provider's email id and a masked address", async () => {
      send.mockResolvedValueOnce(ok("em_999"));
      const { sendEmail } = await loadService();

      await sendEmail("jonathan@example.com", content);

      expect(logger.info).toHaveBeenCalledWith(
        { to: "jo***@example.com", emailId: "em_999", subject: "Hello" },
        "email sent",
      );
      expect(allLogs()).not.toContain("jonathan@example.com");
    });

    it("does not sleep or retry on success", async () => {
      send.mockResolvedValueOnce(ok());
      const { sendEmail } = await loadService();

      await sendEmail("user@example.com", content);

      expect(vi.getTimerCount()).toBe(0);
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  describe("provider errors", () => {
    it("retries a 429 after 500ms and succeeds", async () => {
      send.mockResolvedValueOnce(providerError(429, "rate limited")).mockResolvedValueOnce(ok());
      const { sendEmail } = await loadService();

      const result = settle(sendEmail("user@example.com", content));

      await vi.advanceTimersByTimeAsync(499);
      expect(send).toHaveBeenCalledTimes(1); // still backing off
      await vi.advanceTimersByTimeAsync(1);

      expect(await result).toEqual({ ok: true });
      expect(send).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ attempt: 1, statusCode: 429 }),
        "email send failed, retrying",
      );
    });

    it("retries 5xx with exponential backoff (500ms, then 1000ms) and gives up after 3 attempts", async () => {
      const err = providerError(503, "unavailable");
      send.mockResolvedValue(err);
      const { sendEmail, EmailError } = await loadService();

      const result = settle(sendEmail("user@example.com", content));

      await vi.advanceTimersByTimeAsync(500);
      expect(send).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(send).toHaveBeenCalledTimes(2); // second backoff is 1000ms, not 500
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(3);

      const outcome = await result;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(EmailError);
        expect((outcome.error as Error).message).toBe(
          "Email provider rejected the message: unavailable",
        );
        expect((outcome.error as Error).cause).toEqual(err.error);
      }
      expect(send).toHaveBeenCalledTimes(3); // never a 4th attempt
      expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it.each([400, 401, 403, 404, 422])("does NOT retry a %i (client error)", async (status) => {
      send.mockResolvedValue(providerError(status, "invalid"));
      const { sendEmail, EmailError } = await loadService();

      const result = await settle(sendEmail("user@example.com", content));

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBeInstanceOf(EmailError);
      expect(send).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("does NOT retry when the provider gives no status code (e.g. validation errors)", async () => {
      send.mockResolvedValue(providerError(null, "Invalid `to` field"));
      const { sendEmail } = await loadService();

      const result = await settle(sendEmail("not-an-email", content));

      expect(result.ok).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("includes the provider's message and keeps the original error as cause", async () => {
      const err = providerError(422, "Domain not verified");
      send.mockResolvedValue(err);
      const { sendEmail } = await loadService();

      const result = await settle(sendEmail("user@example.com", content));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect((result.error as Error).message).toContain("Domain not verified");
        expect((result.error as Error).cause).toBe(err.error);
      }
    });

    it("logs the failure once, with a masked recipient", async () => {
      send.mockResolvedValue(providerError(422, "nope"));
      const { sendEmail } = await loadService();

      await settle(sendEmail("jonathan@example.com", content));

      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ to: "jo***@example.com" }),
        "email send failed",
      );
      expect(allLogs()).not.toContain("jonathan@example.com");
    });
  });

  describe("network-level failures (thrown, not returned)", () => {
    it("retries a thrown error and succeeds on the next attempt", async () => {
      send.mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValueOnce(ok());
      const { sendEmail } = await loadService();

      const result = settle(sendEmail("user@example.com", content));
      await vi.advanceTimersByTimeAsync(500);

      expect(await result).toEqual({ ok: true });
      expect(send).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ attempt: 1 }),
        "email send errored, retrying",
      );
    });

    it("wraps the final network error in an EmailError after 3 attempts", async () => {
      const boom = new Error("getaddrinfo ENOTFOUND api.resend.com");
      send.mockRejectedValue(boom);
      const { sendEmail, EmailError } = await loadService();

      const result = settle(sendEmail("user@example.com", content));
      await vi.runAllTimersAsync();

      const outcome = await result;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(EmailError);
        expect((outcome.error as Error).message).toBe("Could not send email");
        expect((outcome.error as Error).cause).toBe(boom);
      }
      expect(send).toHaveBeenCalledTimes(3);
    });

    it("recovers when a network error is followed by a 429 and then success", async () => {
      send
        .mockRejectedValueOnce(new Error("socket hang up"))
        .mockResolvedValueOnce(providerError(429))
        .mockResolvedValueOnce(ok());
      const { sendEmail } = await loadService();

      const result = settle(sendEmail("user@example.com", content));
      await vi.runAllTimersAsync();

      expect(await result).toEqual({ ok: true });
      expect(send).toHaveBeenCalledTimes(3);
    });
  });
});

/* ----------------------------- sendInBackground -------------------------- */

describe("sendInBackground", () => {
  it("returns synchronously without waiting for the provider", async () => {
    send.mockReturnValue(new Promise(() => {})); // never resolves
    const { sendInBackground } = await loadService();

    expect(sendInBackground("user@example.com", content)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("swallows provider failures (a mail outage must not break the caller)", async () => {
    send.mockResolvedValue(providerError(422, "bad"));
    const { sendInBackground } = await loadService();

    expect(() => sendInBackground("user@example.com", content)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    expect(logger.error).toHaveBeenCalledTimes(1); // still observable in logs
  });

  it("swallows exhausted network retries too", async () => {
    send.mockRejectedValue(new Error("ECONNRESET"));
    const { sendInBackground } = await loadService();

    sendInBackground("user@example.com", content);
    await vi.runAllTimersAsync();

    expect(send).toHaveBeenCalledTimes(3);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------ use-case API ----------------------------- */

describe("sendVerificationEmail", () => {
  it("sends a verification email to the right recipient", async () => {
    send.mockResolvedValue(ok());
    const { sendVerificationEmail } = await loadService({ FRONTEND_URL: "https://app.example.com" });

    sendVerificationEmail("user@example.com", "Ayesha", "tok_123");
    await vi.advanceTimersByTimeAsync(0);

    expect(send).toHaveBeenCalledTimes(1);
    const arg = send.mock.calls[0]![0];
    expect(arg.to).toBe("user@example.com");
    expect(arg.subject).toContain("Verify your email");
    expect(arg.html).toContain("Hi Ayesha,");
    expect(arg.text).toContain("https://app.example.com/verify-email?token=tok_123");
    expect(arg.text).toContain("expires in 24 hours");
  });

  it("URL-encodes the token so it can't alter the link", async () => {
    send.mockResolvedValue(ok());
    const { sendVerificationEmail } = await loadService({ FRONTEND_URL: "https://app.example.com" });

    sendVerificationEmail("user@example.com", "A", "x&redirect=https://evil.test/ a+b=");
    await vi.advanceTimersByTimeAsync(0);

    const { text } = send.mock.calls[0]![0];
    expect(text).toContain("?token=x%26redirect%3Dhttps%3A%2F%2Fevil.test%2F%20a%2Bb%3D");
    expect(text).not.toContain("redirect=https://evil.test");
  });

  it("strips a trailing slash from FRONTEND_URL", async () => {
    send.mockResolvedValue(ok());
    const { sendVerificationEmail } = await loadService({ FRONTEND_URL: "https://app.example.com/" });

    sendVerificationEmail("user@example.com", "A", "t");
    await vi.advanceTimersByTimeAsync(0);

    const { text } = send.mock.calls[0]![0];
    expect(text).toContain("https://app.example.com/verify-email?token=t");
    expect(text).not.toContain("com//verify-email");
  });

  it("defaults FRONTEND_URL to localhost:5173", async () => {
    send.mockResolvedValue(ok());
    const { sendVerificationEmail } = await loadService({ FRONTEND_URL: undefined });

    sendVerificationEmail("user@example.com", "A", "t");
    await vi.advanceTimersByTimeAsync(0);

    expect(send.mock.calls[0]![0].text).toContain("http://localhost:5173/verify-email?token=t");
  });

  it("does not throw even if the provider is down", async () => {
    send.mockResolvedValue(providerError(500, "down"));
    const { sendVerificationEmail } = await loadService();

    expect(() => sendVerificationEmail("user@example.com", "A", "t")).not.toThrow();
    await vi.runAllTimersAsync();
  });
});

describe("sendPasswordResetEmail", () => {
  it("sends a reset email with a 60 minute expiry and the reset link", async () => {
    send.mockResolvedValue(ok());
    const { sendPasswordResetEmail } = await loadService({ FRONTEND_URL: "https://app.example.com" });

    sendPasswordResetEmail("user@example.com", "Bilal", "reset_tok");
    await vi.advanceTimersByTimeAsync(0);

    const arg = send.mock.calls[0]![0];
    expect(arg.to).toBe("user@example.com");
    expect(arg.subject).toContain("Reset your");
    expect(arg.text).toContain("https://app.example.com/reset-password?token=reset_tok");
    expect(arg.text).toContain("expires in 60 minutes");
  });

  it("URL-encodes the token", async () => {
    send.mockResolvedValue(ok());
    const { sendPasswordResetEmail } = await loadService({ FRONTEND_URL: "https://app.example.com" });

    sendPasswordResetEmail("user@example.com", "A", "a/b?c=d");
    await vi.advanceTimersByTimeAsync(0);

    expect(send.mock.calls[0]![0].text).toContain("?token=a%2Fb%3Fc%3Dd");
  });

  it("escapes a malicious name in the html part", async () => {
    send.mockResolvedValue(ok());
    const { sendPasswordResetEmail } = await loadService();

    sendPasswordResetEmail("user@example.com", "<script>alert(1)</script>", "t");
    await vi.advanceTimersByTimeAsync(0);

    expect(send.mock.calls[0]![0].html).not.toContain("<script>");
  });
});

/* -------------------------------- TOKEN_TTL ------------------------------ */

describe("TOKEN_TTL", () => {
  it("matches the expiry advertised in the emails", async () => {
    const { TOKEN_TTL } = await loadService();

    expect(TOKEN_TTL.verifyMs).toBe(24 * 60 * 60 * 1000);
    expect(TOKEN_TTL.resetMs).toBe(60 * 60 * 1000);
  });

  it("is consistent with the template copy (24 hours / 60 minutes)", async () => {
    send.mockResolvedValue(ok());
    const { TOKEN_TTL, sendVerificationEmail, sendPasswordResetEmail } = await loadService();

    sendVerificationEmail("a@example.com", "A", "t");
    sendPasswordResetEmail("a@example.com", "A", "t");
    await vi.advanceTimersByTimeAsync(0);

    const [verify, reset] = send.mock.calls.map((c) => c[0].text as string);
    expect(verify).toContain(`${TOKEN_TTL.verifyMs / 3_600_000} hours`);
    expect(reset).toContain(`${TOKEN_TTL.resetMs / 60_000} minutes`);
  });
});

/* ------------------------- production fail-fast checks ------------------- */

describe("production configuration", () => {
  const stubProcessEnv = (vars: Record<string, string>) => {
    for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
  };

  it("throws on import when required vars are missing, naming each one", async () => {
    stubProcessEnv({ RESEND_API_KEY: "", EMAIL_FROM: "", FRONTEND_URL: "" });

    await expect(loadService({ NODE_ENV: "production" })).rejects.toThrow(
      "Missing email env vars: RESEND_API_KEY, EMAIL_FROM, FRONTEND_URL",
    );
  });

  it("only lists the vars that are actually missing", async () => {
    stubProcessEnv({ RESEND_API_KEY: "re_x", EMAIL_FROM: "", FRONTEND_URL: "https://a.test" });

    await expect(loadService({ NODE_ENV: "production" })).rejects.toThrow(
      /^Missing email env vars: EMAIL_FROM$/,
    );
  });

  it("loads normally when everything is configured", async () => {
    stubProcessEnv({
      RESEND_API_KEY: "re_x",
      EMAIL_FROM: "Acme <no-reply@acme.com>",
      FRONTEND_URL: "https://a.test",
    });

    await expect(
      loadService({
        NODE_ENV: "production",
        RESEND_API_KEY: "re_x",
        EMAIL_FROM: "Acme <no-reply@acme.com>",
        FRONTEND_URL: "https://a.test",
      }),
    ).resolves.toHaveProperty("sendEmail");
  });

  it("does not enforce the check outside production", async () => {
    stubProcessEnv({ RESEND_API_KEY: "", EMAIL_FROM: "", FRONTEND_URL: "" });

    await expect(loadService({ NODE_ENV: "development", RESEND_API_KEY: undefined })).resolves.toBeDefined();
  });
});
