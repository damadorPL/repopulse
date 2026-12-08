import { beforeEach, describe, expect, it, vi } from "vitest";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const UnauthorizedError = makeErrorClass("UnauthorizedError");
const ForbiddenError = makeErrorClass("ForbiddenError");

const currentUser = { id: "admin1", isSuperAdmin: true };

const getGitHubQuotaView = vi.fn();

vi.mock("@/lib/auth", () => ({
  UnauthorizedError,
  ForbiddenError,
  getCurrentUserOrThrow: vi.fn(async () => currentUser),
}));

vi.mock("@/server/queries/github-quota", () => ({
  getGitHubQuotaView,
}));

const { getCurrentUserOrThrow } = await import("@/lib/auth");
const { refreshGitHubQuotaAction } = await import("./github-quota");

describe("refreshGitHubQuotaAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.isSuperAdmin = true;
    vi.mocked(getCurrentUserOrThrow).mockResolvedValue(currentUser as never);
  });

  it("returns FORBIDDEN for non-super admins and UNAUTHORIZED when signed out", async () => {
    currentUser.isSuperAdmin = false;
    await expect(refreshGitHubQuotaAction()).resolves.toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });

    vi.mocked(getCurrentUserOrThrow).mockRejectedValueOnce(new UnauthorizedError("Not signed in"));
    await expect(refreshGitHubQuotaAction()).resolves.toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED" },
    });
  });

  it("returns quota data when query succeeds", async () => {
    const quotaData = {
      limit: 5000,
      remaining: 4500,
      used: 500,
      resetAt: "2026-11-05T19:00:00.000Z",
      authenticated: true,
      login: "admin",
    };
    getGitHubQuotaView.mockResolvedValueOnce({ ok: true, data: quotaData });

    const result = await refreshGitHubQuotaAction();
    expect(result).toStrictEqual({ ok: true, data: quotaData });
  });

  it("returns INTERNAL error when query fails", async () => {
    getGitHubQuotaView.mockResolvedValueOnce({ ok: false, error: "Network error" });

    const result = await refreshGitHubQuotaAction();
    expect(result).toStrictEqual({
      ok: false,
      error: { code: "INTERNAL", message: "Network error" },
    });
  });
});
