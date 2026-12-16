import { beforeEach, describe, expect, it, vi } from "vitest";

class MockAPIError extends Error {
  status: string;
  body: Record<string, unknown>;
  constructor(status: string, body: Record<string, unknown>) {
    super(typeof body.message === "string" ? body.message : status);
    this.status = status;
    this.body = body;
  }
}

let capturedAuthConfig: {
  disabledPaths?: string[];
  account?: { accountLinking?: { enabled?: boolean } };
  user?: { additionalFields?: Record<string, { input?: boolean }> };
  databaseHooks?: {
    user?: {
      create?: {
        before: (user: unknown, context: object | undefined) => Promise<unknown>;
        after: () => Promise<void>;
      };
    };
  };
};
let capturedPrismaClient: {
  $transaction: (arg: unknown, ...rest: unknown[]) => Promise<unknown>;
};

const rawTransaction = vi.fn();
const prisma = {
  $transaction: rawTransaction,
  user: { update: vi.fn() },
  invite: { update: vi.fn() },
};
const cookieStore = {
  get: vi.fn(),
  delete: vi.fn(),
};
const admitNewGitHubUser = vi.fn();

const getSessionMock = vi.fn();

vi.mock("better-auth", () => ({
  APIError: MockAPIError,
  betterAuth: vi.fn((config: typeof capturedAuthConfig) => {
    capturedAuthConfig = config;
    return { api: { getSession: getSessionMock } };
  }),
}));
vi.mock("better-auth/adapters/prisma", () => ({
  prismaAdapter: vi.fn((client: typeof capturedPrismaClient) => {
    capturedPrismaClient = client;
    return { adapter: true };
  }),
}));
vi.mock("better-auth/next-js", () => ({ nextCookies: vi.fn(() => ({ id: "next-cookies" })) }));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => cookieStore),
  headers: vi.fn(async () => new Headers()),
}));
vi.mock("@repopulse/db", () => ({
  prisma,
  encryptToken: vi.fn((value: string) => `enc(${value})`),
}));
vi.mock("@/server/registration", () => ({ admitNewGitHubUser }));

const { auth, getCurrentUserOrThrow } = await import("./auth");

describe("auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Trigger lazy proxy initialization
    if (!auth.api) {
      throw new Error("Expected auth.api to be initialized");
    }
  });

  it("disables Better Auth account linking", () => {
    expect(capturedAuthConfig.account?.accountLinking?.enabled).toBe(false);
  });

  it("marks githubId, githubLogin, and isSuperAdmin as non-writable (input: false)", () => {
    expect(capturedAuthConfig.user?.additionalFields?.githubId?.input).toBe(false);
    expect(capturedAuthConfig.user?.additionalFields?.githubLogin?.input).toBe(false);
    expect(capturedAuthConfig.user?.additionalFields?.isSuperAdmin?.input).toBe(false);
  });

  it("disables unused Better Auth HTTP endpoints", () => {
    expect(capturedAuthConfig.disabledPaths).toEqual(
      expect.arrayContaining([
        "/update-user",
        "/sign-in/social",
        "/link-social",
        "/unlink-account",
      ]),
    );
  });

  it("bypasses cookie cache when getCurrentUserOrThrow(true) is called", async () => {
    getSessionMock.mockResolvedValue({
      user: {
        id: "u1",
        email: "u1@example.com",
        emailVerified: true,
        name: "User 1",
        image: null,
        githubId: "123",
        githubLogin: "octocat",
        isSuperAdmin: true,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });

    await getCurrentUserOrThrow();
    expect(getSessionMock).toHaveBeenLastCalledWith({ headers: expect.any(Headers) });

    await getCurrentUserOrThrow(true);
    expect(getSessionMock).toHaveBeenLastCalledWith({
      headers: expect.any(Headers),
      query: { disableCookieCache: true },
    });
  });

  it("passes array-form $transaction straight through without wrapping in txStorage", async () => {
    const batch = [{ query: 1 }, { query: 2 }];
    rawTransaction.mockResolvedValueOnce(["ok1", "ok2"]);

    const res = await capturedPrismaClient.$transaction(batch, { isolationLevel: "Serializable" });
    expect(res).toStrictEqual(["ok1", "ok2"]);
    expect(rawTransaction).toHaveBeenCalledWith(batch, { isolationLevel: "Serializable" });
  });

  it("fails closed in user.create.before when not running inside a $transaction", async () => {
    const before = capturedAuthConfig.databaseHooks?.user?.create?.before;
    expect(before).toBeDefined();
    await expect(before?.({}, {})).rejects.toMatchObject({
      status: "INTERNAL_SERVER_ERROR",
      body: {
        code: "INTERNAL_ERROR",
        message: "Sign-up requires a database transaction.",
      },
    });
    expect(admitNewGitHubUser).not.toHaveBeenCalled();
    expect(cookieStore.delete).not.toHaveBeenCalled();
  });

  it("defers deleting the invite cookie to user.create.after so rolled-back signups preserve it", async () => {
    const txClient = { tx: true };
    rawTransaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => {
      return await fn(txClient);
    });
    cookieStore.get.mockReturnValue({ value: "inv-token-123" });
    admitNewGitHubUser.mockResolvedValueOnce({
      admitted: true,
      isSuperAdmin: false,
      claimedInviteTokenHash: "hash-123",
    });

    const before = capturedAuthConfig.databaseHooks?.user?.create?.before;
    const after = capturedAuthConfig.databaseHooks?.user?.create?.after;

    await capturedPrismaClient.$transaction(async () => {
      await before?.({}, {});
    });

    expect(admitNewGitHubUser).toHaveBeenCalledWith("inv-token-123", txClient);
    expect(cookieStore.delete).not.toHaveBeenCalled();

    await after?.();
    expect(cookieStore.delete).toHaveBeenCalledWith("repopulse_invite");
  });
});
