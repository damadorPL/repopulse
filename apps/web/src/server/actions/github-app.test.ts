import { beforeEach, describe, expect, it, vi } from "vitest";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const UnauthorizedError = makeErrorClass("UnauthorizedError");
const ForbiddenError = makeErrorClass("ForbiddenError");
const GitHubAppAuthError = makeErrorClass("GitHubAppAuthError");
const GitHubRateLimitError = makeErrorClass("GitHubRateLimitError");
const GitHubAppKeyUnreadableError = makeErrorClass("GitHubAppKeyUnreadableError");
const RealtimeUnavailableError = makeErrorClass("RealtimeUnavailableError");

const currentUser = { id: "u1", isSuperAdmin: true, githubLogin: "admin" };
const prisma = {
  instanceSettings: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  verification: { create: vi.fn() },
  $transaction: vi.fn(async (fn: (tx: typeof prisma) => unknown) => await fn(prisma)),
};
const cookieStore = { set: vi.fn(), get: vi.fn(), delete: vi.fn() };
const getAuthenticatedApp = vi.fn();
const updateAppWebhookConfig = vi.fn();
const loadGitHubAppSettings = vi.fn();
const encryptToken = vi.fn((value: string) => `enc(${value})`);
const isRealtimeConfigured = vi.fn(() => false);
const redis = { set: vi.fn(), eval: vi.fn(), get: vi.fn(), del: vi.fn() };
const getReadyRedis = vi.fn(async () => redis);
const env = { appBaseUrl: "https://pulse.example.com" };

vi.mock("@/lib/auth", () => ({
  UnauthorizedError,
  ForbiddenError,
  getCurrentUserOrThrow: vi.fn(async () => currentUser),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(async () => cookieStore) }));
vi.mock("@repopulse/db", () => ({
  prisma,
  INSTANCE_SETTINGS_ID: 1,
  GitHubAppKeyUnreadableError,
  loadGitHubAppSettings,
  GITHUB_APP_SETTINGS_SELECT: {},
  encryptToken,
  decryptToken: (value: string) => value.replace(/^enc\((?<inner>[\s\S]*)\)$/u, "$<inner>"),
}));
vi.mock("@/server/realtime", () => ({
  RealtimeUnavailableError,
  isRealtimeConfigured,
  getReadyRedis,
  withRedisTimeout: async <T>(op: Promise<T>) => await op,
}));
vi.mock("@repopulse/github", () => ({
  GitHubAppAuthError,
  GitHubRateLimitError,
  GitHubRepositoryNotFoundError: makeErrorClass("GitHubRepositoryNotFoundError"),
  InvalidRepositoryInputError: makeErrorClass("InvalidRepositoryInputError"),
  getAuthenticatedApp,
  updateAppWebhookConfig,
  buildAppManifest: ({ appBaseUrl, name }: { appBaseUrl: string; name?: string }) => ({
    name: name ?? "RepoPulse (test)",
    url: appBaseUrl,
  }),
  appManifestFormUrl: (state: string, org?: string) =>
    org !== undefined && org !== ""
      ? `https://github.com/organizations/${org}/settings/apps/new?state=${state}`
      : `https://github.com/settings/apps/new?state=${state}`,
}));
vi.mock("@repopulse/notifications", () => ({ resolveAppBaseUrl: () => env.appBaseUrl }));

const {
  enableGitHubAppWebhooksAction,
  removeGitHubAppSettingsAction,
  saveGitHubAppSettingsAction,
  startGitHubAppManifestAction,
} = await import("./github-app");

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIEsecretsecret\n-----END RSA PRIVATE KEY-----";
const SAVED_ROW = {
  githubAppId: 42,
  githubAppSlug: "repopulse-test",
  githubAppClientId: "Iv1.abc",
  githubAppOwner: "admin",
  githubAppPrivateKeyEncrypted: `enc(${PEM})`,
  githubAppWebhookSecretEncrypted: "enc(hook-secret)",
};

describe("github-app actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.isSuperAdmin = true;
    env.appBaseUrl = "https://pulse.example.com";
    encryptToken.mockImplementation((value: string) => `enc(${value})`);
    isRealtimeConfigured.mockReturnValue(false);
    redis.set.mockResolvedValue("OK");
    redis.eval.mockResolvedValue(1);
    prisma.instanceSettings.updateMany.mockResolvedValue({ count: 1 });
    prisma.verification.create.mockResolvedValue({});
    updateAppWebhookConfig.mockResolvedValue({
      url: "https://pulse.example.com/api/github-app/webhook",
      contentType: "json",
      hasSecret: true,
      insecureSsl: false,
    });
    loadGitHubAppSettings.mockResolvedValue({
      appId: 42,
      slug: "repopulse-test",
      clientId: "Iv1.abc",
      owner: "admin",
      privateKey: PEM,
      webhookSecret: null,
    });
    prisma.instanceSettings.findUnique.mockResolvedValue(SAVED_ROW);
    getAuthenticatedApp.mockResolvedValue({
      id: 42,
      slug: "repopulse-test",
      name: "RepoPulse (test)",
      clientId: "Iv1.abc",
      owner: "admin",
      htmlUrl: "https://github.com/apps/repopulse-test",
    });
  });

  describe("super admin only", () => {
    it("returns FORBIDDEN to members and writes nothing", async () => {
      currentUser.isSuperAdmin = false;
      const results = await Promise.all([
        startGitHubAppManifestAction({ organization: "" }),
        saveGitHubAppSettingsAction({ appId: 42, slug: "repopulse-test", privateKey: PEM }),
        removeGitHubAppSettingsAction(),
        enableGitHubAppWebhooksAction(),
      ]);
      for (const result of results) {
        expect(result).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
      }
      expect(cookieStore.set).not.toHaveBeenCalled();
      expect(prisma.verification.create).not.toHaveBeenCalled();
      expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();
      expect(getAuthenticatedApp).not.toHaveBeenCalled();
      expect(updateAppWebhookConfig).not.toHaveBeenCalled();
      expect(prisma.instanceSettings.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("startGitHubAppManifestAction", () => {
    it("sets a 10-minute httpOnly state cookie and persists a hashed verification nonce", async () => {
      const result = await startGitHubAppManifestAction({
        organization: "my-org",
        name: "RepoPulse prod",
      });
      expect(result.ok).toBeTruthy();
      expect(cookieStore.set).toHaveBeenCalledOnce();
      const [firstCall] = cookieStore.set.mock.calls;
      const [name, state, options] = firstCall ?? [];
      expect(name).toBe("repopulse_github_app_state");
      expect(state).toMatch(/^[A-Za-z0-9_-]{40,}$/u);
      expect(options).toMatchObject({
        httpOnly: true,
        sameSite: "lax",
        maxAge: 600,
        path: "/api/github-app/manifest",
      });
      expect(prisma.verification.create).toHaveBeenCalledWith({
        data: {
          identifier: "github-app-manifest-state",
          value: expect.stringMatching(/^[0-9a-f]{64}$/u),
          expiresAt: expect.any(Date),
        },
      });
    });

    it("returns the GitHub form URL with the cookie state and manifest payload", async () => {
      const result = await startGitHubAppManifestAction({
        organization: "my-org",
        name: "RepoPulse prod",
      });
      expect(result.ok).toBeTruthy();
      if (!result.ok) {
        return;
      }
      const [firstCall] = cookieStore.set.mock.calls;
      const [, state] = firstCall ?? [];
      expect(result.data.formUrl).toBe(
        `https://github.com/organizations/my-org/settings/apps/new?state=${state}`,
      );
      expect(JSON.parse(result.data.manifest)).toStrictEqual({
        name: "RepoPulse prod",
        url: "https://pulse.example.com",
      });
    });

    it("uses a new state each time", async () => {
      await startGitHubAppManifestAction({});
      await startGitHubAppManifestAction({});
      const [firstCall, secondCall] = cookieStore.set.mock.calls;
      expect(firstCall?.[1]).not.toBe(secondCall?.[1]);
    });

    it("rejects an invalid organization and unknown fields", async () => {
      await expect(
        startGitHubAppManifestAction({ organization: "not a login" }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      await expect(
        startGitHubAppManifestAction({ organization: "", extra: 1 } as never),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      expect(cookieStore.set).not.toHaveBeenCalled();
    });

    it("returns UNAVAILABLE when buildAppManifest throws on an invalid APP_BASE_URL", async () => {
      env.appBaseUrl = "not-a-valid-url";
      const github = await import("@repopulse/github");
      vi.spyOn(github, "buildAppManifest").mockImplementationOnce(() => {
        throw new Error("Invalid URL");
      });

      const result = await startGitHubAppManifestAction({ organization: "" });
      expect(result).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
      expect(cookieStore.set).not.toHaveBeenCalled();
    });
  });

  describe("saveGitHubAppSettingsAction", () => {
    it("validates the key with GitHub and stores it encrypted", async () => {
      const result = await saveGitHubAppSettingsAction({
        appId: 42,
        slug: "Repopulse-Test",
        privateKey: PEM,
        webhookSecret: "new-secret",
      });
      expect(result.ok).toBeTruthy();
      expect(prisma.$transaction).toHaveBeenCalledOnce();
      expect(getAuthenticatedApp).toHaveBeenCalledWith({ appId: 42, privateKey: PEM });
      const [firstCall] = prisma.instanceSettings.upsert.mock.calls;
      const data = firstCall?.[0].update;
      expect(data).toMatchObject({
        githubAppId: 42,
        githubAppSlug: "repopulse-test",
        githubAppClientId: "Iv1.abc",
        githubAppOwner: "admin",
        githubAppPrivateKeyEncrypted: `enc(${PEM})`,
        githubAppWebhookSecretEncrypted: "enc(new-secret)",
      });
    });

    it("never contains a secret in the returned view model", async () => {
      const result = await saveGitHubAppSettingsAction({
        appId: 42,
        slug: "Repopulse-Test",
        privateKey: PEM,
        webhookSecret: "new-secret",
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("PRIVATE KEY");
      expect(serialized).not.toContain("hook-secret");
      expect(serialized).not.toContain("new-secret");
      if (result.ok) {
        expect(result.data).toMatchObject({
          configured: true,
          keySaved: true,
          keyReadable: true,
          webhookSecretSaved: true,
        });
      }
    });

    it("keeps the saved webhook secret for the same App and drops it for another App", async () => {
      await saveGitHubAppSettingsAction({ appId: 42, slug: "repopulse-test", privateKey: PEM });
      const [firstCall] = prisma.instanceSettings.upsert.mock.calls;
      expect(firstCall?.[0].update).not.toHaveProperty("githubAppWebhookSecretEncrypted");

      prisma.instanceSettings.findUnique.mockResolvedValueOnce({ githubAppId: 7 });
      await saveGitHubAppSettingsAction({ appId: 42, slug: "repopulse-test", privateKey: PEM });
      const [, secondCall] = prisma.instanceSettings.upsert.mock.calls;
      expect(secondCall?.[0].update).toMatchObject({
        githubAppWebhookSecretEncrypted: null,
      });
    });

    it("rejects a slug or App ID that doesn't match the App GitHub returns", async () => {
      const result = await saveGitHubAppSettingsAction({
        appId: 42,
        slug: "other-app",
        privateKey: PEM,
      });
      expect(result).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();

      getAuthenticatedApp.mockResolvedValueOnce({
        id: 99,
        slug: "repopulse-test",
        name: "RepoPulse (test)",
        clientId: "Iv1.abc",
        owner: "admin",
        htmlUrl: "https://github.com/apps/repopulse-test",
      });
      const mismatchedId = await saveGitHubAppSettingsAction({
        appId: 42,
        slug: "repopulse-test",
        privateKey: PEM,
      });
      expect(mismatchedId).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();
    });

    it("maps a rejected key to INVALID_INPUT without echoing it", async () => {
      getAuthenticatedApp.mockRejectedValueOnce(
        new GitHubAppAuthError("No GitHub App matches this App id and private key."),
      );
      const result = await saveGitHubAppSettingsAction({
        appId: 42,
        slug: "repopulse-test",
        privateKey: PEM,
      });
      expect(result).toStrictEqual({
        ok: false,
        error: {
          code: "INVALID_INPUT",
          message: "No GitHub App matches this App id and private key.",
        },
      });
      expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();
    });

    it.each([
      ["a missing id", { appId: Number.NaN, slug: "repopulse-test", privateKey: PEM }],
      ["a bad slug", { appId: 42, slug: "Not A Slug!", privateKey: PEM }],
      ["something that isn't a PEM", { appId: 42, slug: "repopulse-test", privateKey: "hunter2" }],
      ["unknown fields", { appId: 42, slug: "repopulse-test", privateKey: PEM, owner: "x" }],
    ])("rejects %s before calling GitHub", async (_label, input) => {
      const result = await saveGitHubAppSettingsAction(input);
      expect(result).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
      expect(getAuthenticatedApp).not.toHaveBeenCalled();
    });
  });

  describe("removeGitHubAppSettingsAction", () => {
    it("clears every App column", async () => {
      prisma.instanceSettings.findUnique.mockResolvedValue(null);
      const result = await removeGitHubAppSettingsAction();
      const [firstCall] = prisma.instanceSettings.upsert.mock.calls;
      expect(firstCall?.[0].update).toStrictEqual({
        githubAppId: null,
        githubAppSlug: null,
        githubAppClientId: null,
        githubAppOwner: null,
        githubAppPrivateKeyEncrypted: null,
        githubAppWebhookSecretEncrypted: null,
      });
      expect(result).toMatchObject({
        ok: true,
        data: { configured: false, keySaved: false, webhookSecretSaved: false },
      });
    });
  });

  describe("enableGitHubAppWebhooksAction", () => {
    const WEBHOOK_URL = "https://pulse.example.com/api/github-app/webhook";

    it("generates a secret when none is saved and sends it to GitHub", async () => {
      const result = await enableGitHubAppWebhooksAction({});
      expect(result).toStrictEqual({
        ok: true,
        data: { webhookUrl: WEBHOOK_URL, secretCreated: true },
      });
      expect(updateAppWebhookConfig).toHaveBeenCalledOnce();
      const [firstCall] = updateAppWebhookConfig.mock.calls;
      const [auth, config] = firstCall ?? [];
      expect(auth).toStrictEqual({ appId: 42, privateKey: PEM });
      expect(config).toMatchObject({ url: WEBHOOK_URL, contentType: "json" });
      expect(config.secret).toMatch(/^[0-9a-f]{64}$/u);
    });

    it("stores the generated secret encrypted without returning it", async () => {
      const result = await enableGitHubAppWebhooksAction({});
      const [firstCall] = updateAppWebhookConfig.mock.calls;
      const [, config] = firstCall ?? [];
      expect(prisma.instanceSettings.updateMany).toHaveBeenCalledWith({
        where: { id: 1, githubAppId: 42 },
        data: { githubAppWebhookSecretEncrypted: `enc(${config.secret})` },
      });
      expect(JSON.stringify(result)).not.toContain(config.secret);
    });

    it("reuses the saved secret by default", async () => {
      loadGitHubAppSettings.mockResolvedValue({
        appId: 42,
        slug: "repopulse-test",
        clientId: null,
        owner: null,
        privateKey: PEM,
        webhookSecret: "saved-secret-0123456789",
      });
      await expect(enableGitHubAppWebhooksAction()).resolves.toMatchObject({
        ok: true,
        data: { secretCreated: false },
      });
      const [firstCall] = updateAppWebhookConfig.mock.calls;
      expect(firstCall?.[1].secret).toBe("saved-secret-0123456789");
      expect(prisma.instanceSettings.updateMany).not.toHaveBeenCalled();
    });

    it("rotates the saved secret when requested", async () => {
      loadGitHubAppSettings.mockResolvedValue({
        appId: 42,
        slug: "repopulse-test",
        clientId: null,
        owner: null,
        privateKey: PEM,
        webhookSecret: "saved-secret-0123456789",
      });
      await expect(enableGitHubAppWebhooksAction({ rotateSecret: true })).resolves.toMatchObject({
        ok: true,
        data: { secretCreated: true },
      });
      const [firstCall] = updateAppWebhookConfig.mock.calls;
      const rotated = firstCall?.[1].secret as string;
      expect(rotated).not.toBe("saved-secret-0123456789");
      expect(prisma.instanceSettings.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 1, githubAppId: 42 },
          data: { githubAppWebhookSecretEncrypted: `enc(${rotated})` },
        }),
      );
    });

    it("encrypts before calling GitHub, guards DB write on githubAppId, and serializes via Redis lock", async () => {
      isRealtimeConfigured.mockReturnValue(true);
      redis.set.mockResolvedValueOnce(null);
      await expect(enableGitHubAppWebhooksAction()).resolves.toStrictEqual({
        ok: false,
        error: {
          code: "CONFLICT",
          message: "Webhook configuration is already being updated. Try again in a moment.",
        },
      });
      expect(updateAppWebhookConfig).not.toHaveBeenCalled();

      redis.set.mockResolvedValueOnce("OK");
      prisma.instanceSettings.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(enableGitHubAppWebhooksAction({ rotateSecret: true })).resolves.toMatchObject({
        ok: false,
        error: { code: "CONFLICT" },
      });
      expect(redis.set).toHaveBeenCalledWith(
        "lock:gh-app-webhook-config",
        expect.any(String),
        "PX",
        30_000,
        "NX",
      );
      expect(redis.eval).toHaveBeenCalledOnce();

      encryptToken.mockImplementationOnce(() => {
        throw new Error("missing encryption key");
      });
      await expect(enableGitHubAppWebhooksAction({ rotateSecret: true })).resolves.toMatchObject({
        ok: false,
        error: { code: "INTERNAL" },
      });
      expect(updateAppWebhookConfig).toHaveBeenCalledTimes(1);
    });

    it.each([
      "http://pulse.example.com",
      "https://localhost:3000",
      "https://192.168.1.20",
      "https://repopulse",
      "https://pulse.internal",
    ])("is unavailable for APP_BASE_URL %s", async (appBaseUrl) => {
      env.appBaseUrl = appBaseUrl;
      await expect(enableGitHubAppWebhooksAction()).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });
      expect(loadGitHubAppSettings).not.toHaveBeenCalled();
      expect(updateAppWebhookConfig).not.toHaveBeenCalled();
    });

    it("needs a configured, readable App", async () => {
      loadGitHubAppSettings.mockResolvedValueOnce(null);
      await expect(enableGitHubAppWebhooksAction()).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      loadGitHubAppSettings.mockRejectedValueOnce(
        new GitHubAppKeyUnreadableError("can't be decrypted"),
      );
      await expect(enableGitHubAppWebhooksAction()).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE", message: "can't be decrypted" },
      });
      expect(updateAppWebhookConfig).not.toHaveBeenCalled();
    });

    it("stores nothing when GitHub rejects the change", async () => {
      updateAppWebhookConfig.mockRejectedValueOnce(
        new GitHubAppAuthError("GitHub rejected the App credentials."),
      );
      await expect(enableGitHubAppWebhooksAction()).resolves.toStrictEqual({
        ok: false,
        error: { code: "UNAVAILABLE", message: "GitHub rejected the App credentials." },
      });
      expect(prisma.instanceSettings.updateMany).not.toHaveBeenCalled();
    });

    it("rejects unknown fields", async () => {
      await expect(
        enableGitHubAppWebhooksAction({ secret: "mine" } as never),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_INPUT" },
      });
      expect(updateAppWebhookConfig).not.toHaveBeenCalled();
    });
  });
});
