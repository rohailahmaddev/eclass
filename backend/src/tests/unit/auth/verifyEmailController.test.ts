import { describe, it, expect, vi, beforeEach } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../../logger/logger", () => ({
  createLogger: () => loggerMock,
  logger: loggerMock,
  default: loggerMock,
}));
vi.mock("../../../modules/auth/auth.services", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../modules/auth/auth.services")>()),
  verifyEmailService: vi.fn(),
}));

import { verifyEmailController } from "../../../modules/auth/auth.controllers";
import { verifyEmailService } from "../../../modules/auth/auth.services";
import { ApiError } from "../../../error/apiError";

const makeRes = () => {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const TOKEN = "cd".repeat(32);

describe("verifyEmailController", () => {
  beforeEach(() => vi.clearAllMocks());

  it("passes req.params.token to the service and responds 200 with the user", async () => {
    const user = { id: "u1", email: "a@b.com", fullName: "A B", role: "student" };
    vi.mocked(verifyEmailService).mockResolvedValue(user as never);
    const res = makeRes();
    const next = vi.fn();

    verifyEmailController({ params: { token: TOKEN } } as any, res, next);
    await vi.waitFor(() => expect(res.json).toHaveBeenCalled());

    expect(verifyEmailService).toHaveBeenCalledWith({ token: TOKEN });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({
      statusCode: 200,
      data: user,
      message: "Email verified successfully.",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("forwards service errors to next() and sends no response", async () => {
    const err = new ApiError(400, "Invalid or expired token.");
    vi.mocked(verifyEmailService).mockRejectedValue(err);
    const res = makeRes();
    const next = vi.fn();

    verifyEmailController({ params: { token: TOKEN } } as any, res, next);
    await vi.waitFor(() => expect(next).toHaveBeenCalledWith(err));

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it("does not throw synchronously when params are missing (error goes to next)", async () => {
    vi.mocked(verifyEmailService).mockRejectedValue(new ApiError(400, "bad"));
    const res = makeRes();
    const next = vi.fn();

    expect(() => verifyEmailController({} as any, res, next)).not.toThrow();
    await vi.waitFor(() => expect(next).toHaveBeenCalled());
  });
});
