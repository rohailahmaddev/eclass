import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock("../../../config/env.js", () => ({ env: h.env }));

// APP_NAME is read at import time, so each scenario re-imports a fresh module.
async function loadTemplates(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  for (const k of Object.keys(h.env)) delete h.env[k];
  Object.assign(h.env, env);
  return import("../../../integrations/email/email.template.js");
}

const XSS_NAME = `<img src=x onerror=alert(1)>`;

describe("verificationEmail", () => {
  const params = {
    name: "Ayesha",
    verifyUrl: "https://app.test/verify-email?token=abc123",
    expiresInHours: 24,
  };

  it("returns subject, html and text", async () => {
    const { verificationEmail } = await loadTemplates();
    const mail = verificationEmail(params);

    expect(mail.subject).toBe("Verify your email for eClass");
    expect(mail.html.length).toBeGreaterThan(0);
    expect(mail.text.length).toBeGreaterThan(0);
  });

  it("renders a complete HTML document with a CTA link to the verify URL", async () => {
    const { verificationEmail } = await loadTemplates();
    const { html } = verificationEmail(params);

    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(`href="${params.verifyUrl}"`);
    expect(html).toContain("Verify email");
    // fallback link shown for clients that block buttons
    expect(html).toContain("copy this link into your browser");
  });

  it("mentions the expiry in both html and text", async () => {
    const { verificationEmail } = await loadTemplates();
    const mail = verificationEmail({ ...params, expiresInHours: 48 });

    expect(mail.html).toContain("expires in 48 hours");
    expect(mail.text).toContain("expires in 48 hours");
  });

  it("puts the raw URL on its own line in the plain-text part", async () => {
    const { verificationEmail } = await loadTemplates();
    const lines = verificationEmail(params).text.split("\n");

    expect(lines).toContain(params.verifyUrl);
    expect(lines[0]).toBe("Hi Ayesha,");
  });

  it("escapes HTML in the user's name (no markup injection)", async () => {
    const { verificationEmail } = await loadTemplates();
    const { html } = verificationEmail({ ...params, name: XSS_NAME });

    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("escapes &, <, >, quotes and apostrophes without double-escaping", async () => {
    const { verificationEmail } = await loadTemplates();
    const { html } = verificationEmail({ ...params, name: `<&> "Q" O'Brien` });

    expect(html).toContain("&lt;&amp;&gt; &quot;Q&quot; O&#39;Brien");
    expect(html).not.toContain("&amp;lt;");
  });

  it("escapes the URL inside the href attribute (attribute breakout)", async () => {
    const { verificationEmail } = await loadTemplates();
    const { html } = verificationEmail({
      ...params,
      verifyUrl: `https://app.test/?a=1&b=2"><script>alert(1)</script>`,
    });

    expect(html).not.toContain("<script>");
    expect(html).not.toContain(`"><script`);
    expect(html).toContain("a=1&amp;b=2&quot;&gt;");
  });

  it("does not HTML-escape the plain-text part", async () => {
    const { verificationEmail } = await loadTemplates();
    const { text } = verificationEmail({ ...params, name: "O'Brien & Sons" });

    expect(text).toContain("Hi O'Brien & Sons,");
    expect(text).not.toContain("&amp;");
  });

  it("uses APP_NAME from env and escapes it in html but not in subject/text", async () => {
    const { verificationEmail } = await loadTemplates({ APP_NAME: "Acme <Learn>" });
    const mail = verificationEmail(params);

    expect(mail.subject).toBe("Verify your email for Acme <Learn>");
    expect(mail.html).toContain("Acme &lt;Learn&gt;");
    expect(mail.html).not.toContain("Acme <Learn>");
    expect(mail.text).toContain("Thanks for signing up for Acme <Learn>.");
  });

  it("tells the recipient they can ignore the email if it wasn't them", async () => {
    const { verificationEmail } = await loadTemplates();
    const mail = verificationEmail(params);

    expect(mail.html).toContain("If you didn&#39;t create an account");
    expect(mail.text).toContain("If you didn't create an account");
  });
});

describe("passwordResetEmail", () => {
  const params = {
    name: "Bilal",
    resetUrl: "https://app.test/reset-password?token=xyz",
    expiresInMinutes: 60,
  };

  it("returns the reset subject, using APP_NAME", async () => {
    const { passwordResetEmail } = await loadTemplates({ APP_NAME: "Acme" });
    expect(passwordResetEmail(params).subject).toBe("Reset your Acme password");
  });

  it("falls back to the default app name", async () => {
    const { passwordResetEmail } = await loadTemplates();
    expect(passwordResetEmail(params).subject).toBe("Reset your eClass password");
  });

  it("links to the reset URL and states expiry + single use", async () => {
    const { passwordResetEmail } = await loadTemplates();
    const mail = passwordResetEmail({ ...params, expiresInMinutes: 15 });

    expect(mail.html).toContain(`href="${params.resetUrl}"`);
    expect(mail.html).toContain("expires in 15 minutes");
    expect(mail.html).toContain("can only be used once");
    expect(mail.text).toContain("expires in 15 minutes, single use");
    expect(mail.text.split("\n")).toContain(params.resetUrl);
  });

  it("reassures the recipient that their password won't change if they ignore it", async () => {
    const { passwordResetEmail } = await loadTemplates();
    const mail = passwordResetEmail(params);

    expect(mail.text).toContain("Your password won't change.");
    expect(mail.html).toContain("Your password won&#39;t change.");
  });

  it("escapes HTML in the user's name", async () => {
    const { passwordResetEmail } = await loadTemplates();
    const { html } = passwordResetEmail({ ...params, name: XSS_NAME });

    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("escapes the reset URL in href", async () => {
    const { passwordResetEmail } = await loadTemplates();
    const { html } = passwordResetEmail({
      ...params,
      resetUrl: `https://app.test/r?x=1&y="onmouseover="alert(1)`,
    });

    expect(html).not.toContain(`"onmouseover="`);
    expect(html).toContain("x=1&amp;y=&quot;onmouseover=&quot;alert(1)");
  });
});

describe("template hygiene", () => {
  beforeEach(() => vi.resetModules());

  it("never leaks the literal string 'undefined' or '[object Object]'", async () => {
    const { verificationEmail, passwordResetEmail } = await loadTemplates();
    const mails = [
      verificationEmail({ name: "A", verifyUrl: "https://x.test/v", expiresInHours: 24 }),
      passwordResetEmail({ name: "A", resetUrl: "https://x.test/r", expiresInMinutes: 60 }),
    ];

    for (const m of mails) {
      for (const part of [m.subject, m.html, m.text]) {
        expect(part).not.toMatch(/undefined|\[object Object\]|NaN/);
      }
    }
  });
});
