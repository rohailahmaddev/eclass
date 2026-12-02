import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* ------------------------------- mocks ---------------------------------- */

const h = vi.hoisted(() => ({
  uploadStream: vi.fn(),
  destroy: vi.fn(),
  url: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../../integrations/cloudinary/cloudinary.js", () => ({
  cloudinary: {
    uploader: { upload_stream: h.uploadStream, destroy: h.destroy },
    url: h.url,
  },
}));
vi.mock("../../../logger/logger.js", () => ({ createLogger: () => h.logger }));
vi.mock("../../../error/apiError.js", () => ({ ApiError: class ApiError extends Error {} }));

import {
  StorageError,
  deleteImage,
  imageUrl,
  publicIdFromUrl,
  uploadAvatar,
} from "../../../integrations/cloudinary/cloudinary.services.js";

/* ------------------------------- helpers -------------------------------- */

const { uploadStream, destroy, logger } = h;

type UploadCb = (error: unknown, result: unknown) => void;

const uploadResponse = (overrides: Record<string, unknown> = {}) => ({
  public_id: "eclass/avatars/abc123",
  secure_url: "https://res.cloudinary.com/demo/image/upload/v1/eclass/avatars/abc123.webp",
  width: 512,
  height: 512,
  bytes: 20480,
  format: "webp",
  version: 1,
  etag: "ignored",
  ...overrides,
});

/** Queue one upload_stream outcome. The callback fires when the stream is ended with a buffer. */
const queueUpload = (outcome: { error?: unknown; result?: unknown }) => {
  const end = vi.fn();
  uploadStream.mockImplementationOnce((_opts: unknown, cb: UploadCb) => {
    end.mockImplementation(() => cb(outcome.error ?? null, outcome.result ?? undefined));
    return { end };
  });
  return end;
};

const queueUploadOk = (overrides?: Record<string, unknown>) =>
  queueUpload({ result: uploadResponse(overrides) });

const cloudErr = (http_code: number, message = "cloudinary error") =>
  Object.assign(new Error(message), { http_code });
const netErr = (code: string) => Object.assign(new Error(code), { code });

const settle = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

const buffer = Buffer.from("fake-image-bytes");

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/* ------------------------------ StorageError ----------------------------- */

describe("StorageError", () => {
  it("is an Error with a stable name and preserves the cause", () => {
    const cause = new Error("root");
    const err = new StorageError("Could not upload image", { cause });

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("StorageError");
    expect(err.cause).toBe(cause);
  });
});

/* ------------------------------ uploadAvatar ----------------------------- */

describe("uploadAvatar", () => {
  describe("success", () => {
    it("maps the Cloudinary response to StoredImage and drops extra fields", async () => {
      queueUploadOk();

      const image = await uploadAvatar(buffer);

      expect(image).toEqual({
        publicId: "eclass/avatars/abc123",
        url: "https://res.cloudinary.com/demo/image/upload/v1/eclass/avatars/abc123.webp",
        width: 512,
        height: 512,
        bytes: 20480,
        format: "webp",
      });
    });

    it("streams the exact buffer to Cloudinary", async () => {
      const end = queueUploadOk();

      await uploadAvatar(buffer);

      expect(end).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledWith(buffer);
    });

    it("uploads to the avatar folder with a 30s timeout as an image", async () => {
      queueUploadOk();

      await uploadAvatar(buffer);

      expect(uploadStream).toHaveBeenCalledWith(
        expect.objectContaining({
          resource_type: "image",
          timeout: 30_000,
          folder: "eclass/avatars",
        }),
        expect.any(Function),
      );
    });

    it("enforces server-side format restrictions", async () => {
      queueUploadOk();

      await uploadAvatar(buffer);

      const opts = uploadStream.mock.calls[0]![0];
      expect(opts.allowed_formats).toEqual(["jpg", "jpeg", "png", "webp"]);
      expect(opts.allowed_formats).not.toContain("svg"); // SVG can carry scripts
      expect(opts.allowed_formats).not.toContain("gif");
    });

    it("crops to a 512x512 smart-filled square then optimises quality/format", async () => {
      queueUploadOk();

      await uploadAvatar(buffer);

      expect(uploadStream.mock.calls[0]![0].transformation).toEqual([
        { width: 512, height: 512, crop: "fill", gravity: "auto" },
        { quality: "auto", fetch_format: "auto" },
      ]);
    });

    it("overwrites and invalidates the CDN cache", async () => {
      queueUploadOk();

      await uploadAvatar(buffer);

      expect(uploadStream.mock.calls[0]![0]).toMatchObject({ overwrite: true, invalidate: true });
    });

    it("logs the public id and size, but never the image bytes", async () => {
      queueUploadOk();

      await uploadAvatar(buffer);

      expect(logger.info).toHaveBeenCalledWith(
        { publicId: "eclass/avatars/abc123", bytes: 20480 },
        "avatar uploaded",
      );
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain("fake-image-bytes");
    });

    it("does not wait or retry when the first attempt works", async () => {
      queueUploadOk();

      await uploadAvatar(buffer);

      expect(uploadStream).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("retries", () => {
    it.each([
      ["HTTP 500", cloudErr(500)],
      ["HTTP 503", cloudErr(503)],
      ["HTTP 499 (Cloudinary timeout)", cloudErr(499)],
      ["ECONNRESET", netErr("ECONNRESET")],
      ["ETIMEDOUT", netErr("ETIMEDOUT")],
      ["EAI_AGAIN", netErr("EAI_AGAIN")],
      ["ECONNREFUSED", netErr("ECONNREFUSED")],
    ])("retries a transient failure: %s", async (_label, error) => {
      queueUpload({ error });
      queueUploadOk();

      const result = settle(uploadAvatar(buffer));
      await vi.advanceTimersByTimeAsync(300);

      expect((await result).ok).toBe(true);
      expect(uploadStream).toHaveBeenCalledTimes(2);
    });

    it("backs off 300ms then 600ms and makes exactly 3 attempts", async () => {
      const boom = cloudErr(502, "bad gateway");
      queueUpload({ error: boom });
      queueUpload({ error: boom });
      queueUpload({ error: boom });

      const result = settle(uploadAvatar(buffer));

      await vi.advanceTimersByTimeAsync(299);
      expect(uploadStream).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(uploadStream).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(599);
      expect(uploadStream).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(uploadStream).toHaveBeenCalledTimes(3);

      const outcome = await result;
      expect(outcome.ok).toBe(false);
      expect(vi.getTimerCount()).toBe(0); // no 4th attempt scheduled
      expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["HTTP 400 (bad file)", cloudErr(400, "Invalid image file")],
      ["HTTP 401 (bad credentials)", cloudErr(401)],
      ["HTTP 420 (rate limited)", cloudErr(420)],
      ["HTTP 404", cloudErr(404)],
      ["a plain Error", new Error("something odd")],
      ["an unknown network code", netErr("ENOENT")],
    ])("does NOT retry a permanent failure: %s", async (_label, error) => {
      queueUpload({ error });

      const result = await settle(uploadAvatar(buffer));

      expect(result.ok).toBe(false);
      expect(uploadStream).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("failure", () => {
    it("wraps the final error in a StorageError and keeps it as cause", async () => {
      const root = cloudErr(400, "Invalid image file");
      queueUpload({ error: root });

      const result = await settle(uploadAvatar(buffer));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(StorageError);
        expect((result.error as Error).message).toBe("Could not upload image");
        expect((result.error as Error).cause).toBe(root);
      }
    });

    it("hides provider details from the message (safe to surface to callers)", async () => {
      queueUpload({ error: cloudErr(401, "Invalid API key sk_live_secret") });

      const result = await settle(uploadAvatar(buffer));

      expect(result.ok).toBe(false);
      if (!result.ok) expect((result.error as Error).message).not.toContain("sk_live_secret");
    });

    it("treats an empty callback (no error, no result) as a failure", async () => {
      queueUpload({});

      const result = await settle(uploadAvatar(buffer));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(StorageError);
        expect(((result.error as Error).cause as Error).message).toBe("Empty Cloudinary response");
      }
      expect(uploadStream).toHaveBeenCalledTimes(1); // not transient
    });

    it("handles upload_stream throwing synchronously", async () => {
      const boom = new Error("sdk blew up");
      uploadStream.mockImplementationOnce(() => {
        throw boom;
      });

      const result = await settle(uploadAvatar(buffer));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(StorageError);
        expect((result.error as Error).cause).toBe(boom);
      }
    });

    it("logs the failure once", async () => {
      queueUpload({ error: cloudErr(400) });

      await settle(uploadAvatar(buffer));

      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(expect.any(Object), "avatar upload failed");
    });
  });
});

/* ------------------------------- deleteImage ----------------------------- */

describe("deleteImage", () => {
  it("destroys the image with cache invalidation", async () => {
    destroy.mockResolvedValueOnce({ result: "ok" });

    await deleteImage("eclass/avatars/abc123");

    expect(destroy).toHaveBeenCalledWith("eclass/avatars/abc123", {
      resource_type: "image",
      invalidate: true,
    });
  });

  it("logs the outcome", async () => {
    destroy.mockResolvedValueOnce({ result: "ok" });

    await deleteImage("eclass/avatars/abc123");

    expect(logger.info).toHaveBeenCalledWith(
      { publicId: "eclass/avatars/abc123", result: "ok" },
      "image deleted",
    );
  });

  it("is idempotent: 'not found' counts as success", async () => {
    destroy.mockResolvedValueOnce({ result: "not found" });

    await expect(deleteImage("gone")).resolves.toBeUndefined();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each(["error", "invalid", "", "OK"])(
    "rejects an unexpected destroy result %j and does not retry it",
    async (unexpected) => {
      destroy.mockResolvedValue({ result: unexpected });

      const result = await settle(deleteImage("x"));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(StorageError);
        expect((result.error as Error).message).toBe("Could not delete image");
        expect(((result.error as Error).cause as Error).message).toContain(
          `Unexpected Cloudinary destroy result: ${unexpected}`,
        );
      }
      expect(destroy).toHaveBeenCalledTimes(1);
    },
  );

  it("retries transient failures and then succeeds", async () => {
    destroy.mockRejectedValueOnce(cloudErr(503)).mockResolvedValueOnce({ result: "ok" });

    const result = settle(deleteImage("x"));
    await vi.advanceTimersByTimeAsync(300);

    expect((await result).ok).toBe(true);
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it("gives up after 3 transient failures with a StorageError", async () => {
    const boom = netErr("ECONNRESET");
    destroy.mockRejectedValue(boom);

    const result = settle(deleteImage("x"));
    await vi.runAllTimersAsync();

    const outcome = await result;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(StorageError);
      expect((outcome.error as Error).cause).toBe(boom);
    }
    expect(destroy).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 4xx", async () => {
    destroy.mockRejectedValue(cloudErr(401));

    const result = await settle(deleteImage("x"));

    expect(result.ok).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("includes the public id in the failure log", async () => {
    destroy.mockRejectedValue(cloudErr(400));

    await settle(deleteImage("eclass/avatars/abc123"));

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ publicId: "eclass/avatars/abc123" }),
      "image delete failed",
    );
  });
});

/* ----------------------------- publicIdFromUrl --------------------------- */

describe("publicIdFromUrl", () => {
  const base = "https://res.cloudinary.com/demo/image/upload";

  it.each([
    ["versioned URL", `${base}/v1234567890/eclass/avatars/abc123.jpg`, "eclass/avatars/abc123"],
    ["unversioned URL", `${base}/eclass/avatars/abc123.png`, "eclass/avatars/abc123"],
    ["root-level asset", `${base}/v1/abc123.webp`, "abc123"],
    ["deeply nested folders", `${base}/v1/a/b/c/d/e.jpeg`, "a/b/c/d/e"],
    ["uppercase extension", `${base}/v1/eclass/avatars/abc.PNG`, "eclass/avatars/abc"],
    ["query string without dots", `${base}/v1/eclass/avatars/abc.jpg?_a=xyz`, "eclass/avatars/abc"],
    ["dots inside the public id", `${base}/v1/eclass/user.name.pic.jpg`, "eclass/user.name.pic"],
  ])("extracts the public id from a %s", (_label, url, expected) => {
    expect(publicIdFromUrl(url)).toBe(expected);
  });

  it.each([
    ["an empty string", ""],
    ["a non-Cloudinary URL", "https://example.com/avatar.jpg"],
    ["a video URL", "https://res.cloudinary.com/demo/video/upload/v1/eclass/clip.mp4"],
    ["a URL with no file extension", `${base}/v1/eclass/avatars/abc123`],
    ["garbage", "not a url at all"],
  ])("returns null for %s", (_label, url) => {
    expect(publicIdFromUrl(url)).toBeNull();
  });

  /*
   * Known bugs, pinned with it.fails: the suite stays green today and goes red
   * the moment the regex is fixed, reminding you to flip these to plain `it`.
   */
  it.fails("ignores dots inside the query string (e.g. ?v=1.2)", () => {
    expect(publicIdFromUrl(`${base}/v1/eclass/avatars/abc.jpg?v=1.2`)).toBe("eclass/avatars/abc");
  });

  it.fails("strips transformation segments (documented as unsupported)", () => {
    expect(publicIdFromUrl(`${base}/w_100,c_fill/v1/eclass/avatars/abc.jpg`)).toBe(
      "eclass/avatars/abc",
    );
  });
});

/* -------------------------------- imageUrl ------------------------------- */

describe("imageUrl", () => {
  it("builds an optimised, https, smart-cropped square at the default 128px", () => {
    h.url.mockReturnValueOnce("https://res.cloudinary.com/demo/image/upload/x");

    const url = imageUrl("eclass/avatars/abc123");

    expect(url).toBe("https://res.cloudinary.com/demo/image/upload/x");
    expect(h.url).toHaveBeenCalledWith("eclass/avatars/abc123", {
      width: 128,
      height: 128,
      crop: "fill",
      gravity: "auto",
      fetch_format: "auto",
      quality: "auto",
      secure: true,
    });
  });

  it("uses the requested size for both dimensions", () => {
    imageUrl("id", 64);

    expect(h.url).toHaveBeenCalledWith(
      "id",
      expect.objectContaining({ width: 64, height: 64 }),
    );
  });

  it("always requests https", () => {
    imageUrl("id");
    expect(h.url.mock.calls[0]![1]).toMatchObject({ secure: true });
  });
});
