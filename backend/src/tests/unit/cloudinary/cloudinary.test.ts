import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  config: vi.fn(),
  env: {} as Record<string, string | undefined>,
}));

vi.mock("cloudinary", () => ({ v2: { config: h.config } }));
vi.mock("../../../config/env.js", () => ({ env: h.env }));

const REQUIRED = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const;

/** cloudinary.ts configures the SDK at import time, so every scenario loads a fresh copy. */
async function load(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  for (const k of Object.keys(h.env)) delete h.env[k];
  Object.assign(h.env, env);
  return import("../../../integrations/cloudinary/cloudinary.js");
}

const stubProcessEnv = (vars: Partial<Record<(typeof REQUIRED)[number], string>>) => {
  for (const name of REQUIRED) vi.stubEnv(name, vars[name] ?? "");
};

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("cloudinary bootstrap", () => {
  it("fails fast listing every missing variable", async () => {
    stubProcessEnv({});

    await expect(load()).rejects.toThrow(
      "Missing Cloudinary env vars: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET",
    );
    expect(h.config).not.toHaveBeenCalled();
  });

  it.each(REQUIRED)("fails when only %s is missing", async (missing) => {
    const all = {
      CLOUDINARY_CLOUD_NAME: "demo",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
    };
    stubProcessEnv({ ...all, [missing]: undefined });

    await expect(load()).rejects.toThrow(new RegExp(`^Missing Cloudinary env vars: ${missing}$`));
  });

  it("configures the SDK with https-only URLs and the credentials from env", async () => {
    stubProcessEnv({
      CLOUDINARY_CLOUD_NAME: "demo",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
    });

    await load({
      CLOUD_NAME: "demo",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
    });

    expect(h.config).toHaveBeenCalledTimes(1);
    expect(h.config).toHaveBeenCalledWith({
      cloud_name: "demo",
      api_key: "key",
      api_secret: "secret",
      secure: true,
    });
  });

  it("re-exports the configured v2 client", async () => {
    stubProcessEnv({
      CLOUDINARY_CLOUD_NAME: "demo",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
    });

    const mod = await load({ CLOUD_NAME: "demo" });

    expect(mod.cloudinary).toBeDefined();
    expect(mod.cloudinary.config).toBe(h.config);
  });

  // The guard validates process.env.CLOUDINARY_CLOUD_NAME but config() reads env.CLOUD_NAME.
  // If your env loader doesn't map one to the other, the SDK is configured without a cloud name.
  // Flip this to a normal `it` once cloudinary.ts reads a single consistent variable.
  it.fails("passes the validated CLOUDINARY_CLOUD_NAME to the SDK (known mismatch)", async () => {
    stubProcessEnv({
      CLOUDINARY_CLOUD_NAME: "demo",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
    });

    await load({ CLOUDINARY_API_KEY: "key", CLOUDINARY_API_SECRET: "secret" });

    expect(h.config).toHaveBeenCalledWith(expect.objectContaining({ cloud_name: "demo" }));
  });
});
