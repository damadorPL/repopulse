import { createHash } from "node:crypto";

import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const redirectError = (url: string) => Object.assign(new Error(`NEXT_REDIRECT:${url}`), { url });

const cookieStore = {
  get: vi.fn(),
  set: vi.fn(),
};
const prisma = {
  verification: { deleteMany: vi.fn() },
  instanceSettings: { upsert: vi.fn() },
  $queryRaw: vi.fn(),
};
const encryptToken = vi.fn((value: string) => `enc(${value})`);
const convertAppManifest = vi.fn();
const getCurrentUserOrThrow = vi.fn();

vi.mock("next/headers", () => ({ cookies: vi.fn(async () => cookieStore) }));
vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: vi.fn((url: string) => {
    throw redirectError(url);
  }),
}));
vi.mock("@repopulse/db", () => ({
  prisma,
  encryptToken,
  INSTANCE_SETTINGS_ID: 1,
}));
vi.mock("@repopulse/github", () => ({
  GitHubRateLimitError: class extends Error {},
  convertAppManifest,
}));
vi.mock("@/lib/auth", () => ({
  UnauthorizedError: class extends Error {},
  getCurrentUserOrThrow,
}));

const { GET } = await import("./route");

const makeRequest = (code: string, state: string): NextRequest =>
  ({
    nextUrl: new URL(
      `https://pulse.example.com/api/github-app/manifest/callback?code=${code}&state=${state}`,
    ),
  }) as unknown as NextRequest;

describe("GET /api/github-app/manifest/callback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCurrentUserOrThrow.mockResolvedValue({ id: "admin1", isSuperAdmin: true });
    cookieStore.get.mockReturnValue({ value: "state-nonce" });
    prisma.verification.deleteMany.mockResolvedValue({ count: 1 });
    prisma.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    encryptToken.mockImplementation((value: string) => `enc(${value})`);
    convertAppManifest.mockResolvedValue({
      id: 42,
      slug: "repopulse-test",
      clientId: "Iv1.abc",
      owner: "admin",
      pem: "pem-key",
      webhookSecret: "hook-secret",
    });
  });

  it("consumes the DB state nonce and runs preflight before exchanging the manifest code", async () => {
    await expect(GET(makeRequest("code-1", "state-nonce"))).rejects.toMatchObject({
      url: "/admin/github-app?created=1",
    });

    const expectedHash = createHash("sha256").update("state-nonce").digest("hex");
    expect(prisma.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        identifier: "github-app-manifest-state",
        value: expectedHash,
        expiresAt: { gt: expect.any(Date) },
      },
    });
    expect(encryptToken).toHaveBeenCalledWith("preflight");
    expect(prisma.$queryRaw).toHaveBeenCalledOnce();
    expect(convertAppManifest).toHaveBeenCalledWith("code-1");
  });

  it("redirects with error=state when the verification nonce was already consumed or expired", async () => {
    prisma.verification.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(GET(makeRequest("code-1", "state-nonce"))).rejects.toMatchObject({
      url: "/admin/github-app?error=state",
    });
    expect(convertAppManifest).not.toHaveBeenCalled();
  });

  it("redirects with error=unknown when preflight fails before calling GitHub", async () => {
    prisma.$queryRaw.mockRejectedValueOnce(new Error("db read-only"));
    await expect(GET(makeRequest("code-1", "state-nonce"))).rejects.toMatchObject({
      url: "/admin/github-app?error=unknown",
    });
    expect(convertAppManifest).not.toHaveBeenCalled();
  });
});
