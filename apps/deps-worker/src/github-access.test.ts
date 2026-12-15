import { afterEach, describe, expect, it, vi } from "vitest";

import { GitHubAppAuthError, GitHubAppInstallationError } from "@repopulse/github";

import {
  GitHubAccess,
  orderApps,
  PRIVATE_WITHOUT_APP_MESSAGE,
  TOKEN_REFRESH_MARGIN_MS,
} from "./github-access.js";

const APP = {
  id: "app_1",
  appId: 1,
  slug: "repopulse",
  clientId: null,
  owner: null,
  privateKey: "PEM",
  webhookSecret: null,
};
const PROJECT = { owner: "acme", name: "widget", githubRepoId: 42n, isPrivate: false };
const USER = { id: "u1", githubAccessTokenEncrypted: "enc" };

const setup = (
  options: {
    apps?: (typeof APP)[];
    unreadableAppIds?: number[];
    installed?: boolean;
    tokenError?: Error;
    log?: { warn: (arg1: string | Record<string, unknown>, arg2?: string) => void };
  } = {},
) => {
  let clock = 1_000_000;
  let issued = 0;
  const createInstallationToken = vi.fn(
    async (
      _auth: unknown,
      _id: number,
      _opts: { repositoryIds: number[]; permissions: Record<string, string> },
    ) => {
      if (options.tokenError) {
        throw options.tokenError;
      }
      issued += 1;
      return { token: `ghs_secret_${issued}`, expiresAt: new Date(clock + 60 * 60_000) };
    },
  );
  const access = new GitHubAccess({
    loadApps: async () => ({
      apps: options.apps ?? [APP],
      unreadableAppIds: options.unreadableAppIds ?? [],
    }),
    github: {
      createAppOctokit: vi.fn(() => ({}) as never),
      getRepoInstallation: vi.fn(async () =>
        options.installed === false ? null : { installationId: 7, accountLogin: "acme" },
      ),
      createInstallationToken,
    },
    decrypt: (value) => {
      if (value === "corrupt") {
        throw new Error("bad key");
      }
      return `gho_${value}`;
    },
    now: () => clock,
    ...(options.log ? { log: options.log } : {}),
  });
  return { access, createInstallationToken, tick: (ms: number) => (clock += ms) };
};

const requireApp = async (access: GitHubAccess) => {
  const [app] = await access.apps();
  if (!app) {
    throw new Error("Expected GitHub App context");
  }
  return app;
};

describe(orderApps, () => {
  const apps = [
    { auth: { appId: 1, privateKey: "K1" }, slug: "app-1", owner: "other-org" },
    { auth: { appId: 2, privateKey: "K2" }, slug: "app-2", owner: "Acme" },
    { auth: { appId: 3, privateKey: "K3" }, slug: "app-3", owner: null },
  ];

  it("prioritizes preferredAppId, then owner match, then creation order", () => {
    expect(orderApps(apps, "acme").map((a) => a.auth.appId)).toStrictEqual([2, 1, 3]);
    expect(orderApps(apps, "acme", 3).map((a) => a.auth.appId)).toStrictEqual([3, 2, 1]);
  });
});

describe(GitHubAccess, () => {
  afterEach(() => vi.restoreAllMocks());

  it("caches installation tokens per repository and scope", async () => {
    const { access, createInstallationToken } = setup();
    const app = await requireApp(access);
    await expect(access.installationToken(app, 7, 42n, "read")).resolves.toBe("ghs_secret_1");
    await expect(access.installationToken(app, 7, 42n, "read")).resolves.toBe("ghs_secret_1");
    await expect(access.installationToken(app, 7, 42n, "write")).resolves.toBe("ghs_secret_2");
    expect(createInstallationToken.mock.calls.at(0)?.[2]).toStrictEqual({
      repositoryIds: [42],
      permissions: { contents: "read", pull_requests: "read" },
    });
    expect(createInstallationToken.mock.calls.at(1)?.[2]).toStrictEqual({
      repositoryIds: [42],
      permissions: { contents: "write", pull_requests: "write" },
    });
  });

  it("refreshes cached tokens 5 minutes before expiry and invalidates by installation", async () => {
    const { access, tick } = setup();
    const app = await requireApp(access);
    await expect(access.installationToken(app, 7, 42n, "read")).resolves.toBe("ghs_secret_1");

    tick(60 * 60_000 - TOKEN_REFRESH_MARGIN_MS - 1);
    await expect(access.installationToken(app, 7, 42n, "read")).resolves.toBe("ghs_secret_1");
    tick(2);
    await expect(access.installationToken(app, 7, 42n, "read")).resolves.toBe("ghs_secret_2");

    access.invalidate(7);
    expect(access.cachedTokenCount).toBe(0);
  });

  it("uses only the installation token when the App is installed", async () => {
    const { access } = setup();
    await expect(access.readAccess({ ...PROJECT, isPrivate: true }, USER)).resolves.toMatchObject({
      kind: "ok",
      installationId: 7,
      candidates: [{ source: "app", token: "ghs_secret_1" }],
    });
  });

  it("auto-detects the installed App across multiple configured Apps", async () => {
    const app1 = { ...APP, id: "a1", appId: 10, slug: "personal-app", owner: "alice" };
    const app2 = { ...APP, id: "a2", appId: 20, slug: "acme-app", owner: "acme" };
    const getRepoInstallation = vi.fn(async (auth: { appId: number }) =>
      auth.appId === 20 ? { installationId: 77, accountLogin: "acme" } : null,
    );
    const access = new GitHubAccess({
      loadApps: async () => ({ apps: [app1, app2], unreadableAppIds: [] }),
      github: {
        createAppOctokit: vi.fn(() => ({}) as never),
        getRepoInstallation,
        createInstallationToken: vi.fn(async () => ({
          token: "ghs_app2",
          expiresAt: new Date(Date.now() + 60_000),
        })),
      },
    });

    const result = await access.readAccess({ ...PROJECT, isPrivate: true }, USER);
    expect(result).toMatchObject({
      kind: "ok",
      installationId: 77,
      app: { auth: { appId: 20 }, slug: "acme-app", owner: "acme" },
      candidates: [{ source: "app", token: "ghs_app2" }],
    });
    // Owner match puts app2 first, so only 1 lookup was needed.
    expect(getRepoInstallation).toHaveBeenCalledOnce();
  });

  it("falls back to another App when the preferred App is not installed or fails auth", async () => {
    const app1 = { ...APP, id: "a1", appId: 10, slug: "broken-app", owner: "acme" };
    const app2 = { ...APP, id: "a2", appId: 20, slug: "working-app", owner: "other" };
    const warn = vi.fn();
    const getRepoInstallation = vi.fn(async (auth: { appId: number }) => {
      if (auth.appId === 10) {
        throw new GitHubAppAuthError("bad key");
      }
      return { installationId: 88, accountLogin: "acme" };
    });
    const access = new GitHubAccess({
      loadApps: async () => ({ apps: [app1, app2], unreadableAppIds: [] }),
      github: {
        createAppOctokit: vi.fn(() => ({}) as never),
        getRepoInstallation,
        createInstallationToken: vi.fn() as never,
      },
      log: { warn },
    });

    const matched = await access.resolveInstallation("acme", "widget", {
      preferredAppId: 10,
      strict: true,
    });
    expect(matched).toMatchObject({
      installationId: 88,
      app: { auth: { appId: 20 }, slug: "working-app" },
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("falls back to the owner's OAuth token, then anonymous", async () => {
    const { access } = setup({ installed: false });
    await expect(access.readAccess(PROJECT, USER)).resolves.toMatchObject({
      kind: "ok",
      installationId: null,
      candidates: [
        { source: "oauth", token: "gho_enc" },
        { source: "anonymous", token: undefined },
      ],
    });
    const noApp = setup({ apps: [] });
    await expect(
      noApp.access.readAccess(PROJECT, { id: "u1", githubAccessTokenEncrypted: "corrupt" }),
    ).resolves.toMatchObject({
      candidates: [{ source: "anonymous", token: undefined }],
    });
  });

  it("refuses a private repository without the App (no retry, user-safe message)", async () => {
    for (const ctx of [
      setup({ apps: [] }),
      setup({ installed: false }),
      setup({ tokenError: new GitHubAppInstallationError("lacks permissions", 422) }),
    ]) {
      await expect(
        ctx.access.readAccess({ ...PROJECT, isPrivate: true }, USER),
      ).resolves.toStrictEqual({
        kind: "private-without-app",
        message: PRIVATE_WITHOUT_APP_MESSAGE,
      });
    }
  });

  it("logs unreadable App IDs once and skips them", async () => {
    const warn = vi.fn();
    const { access } = setup({ apps: [], unreadableAppIds: [99], log: { warn } });
    await expect(access.apps()).resolves.toStrictEqual([]);
    await expect(access.apps()).resolves.toStrictEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("caches appOctokit per App and recreates it on key rotation", async () => {
    let privateKey = "PEM-1";
    const createAppOctokit = vi.fn(() => ({}) as never);
    const getRepoInstallation = vi.fn(async () => ({ installationId: 9, accountLogin: "acme" }));
    const access = new GitHubAccess({
      loadApps: async () => ({
        apps: [
          { ...APP, privateKey },
          { ...APP, id: "app_2", appId: 2, slug: "second", privateKey: "PEM-OTHER" },
        ],
        unreadableAppIds: [],
      }),
      github: {
        createAppOctokit,
        getRepoInstallation,
        createInstallationToken: vi.fn() as never,
      },
    });

    await expect(access.resolveInstallation("acme", "widget")).resolves.toMatchObject({
      installationId: 9,
    });
    await expect(access.resolveInstallation("acme", "widget")).resolves.toMatchObject({
      installationId: 9,
    });
    expect(createAppOctokit).toHaveBeenCalledOnce();

    // Key rotation creates a new App Octokit
    privateKey = "PEM-2";
    await expect(access.resolveInstallation("acme", "widget")).resolves.toMatchObject({
      installationId: 9,
    });
    expect(createAppOctokit).toHaveBeenCalledTimes(2);
  });

  it("returns null on GitHubAppAuthError unless strict is true", async () => {
    const access = new GitHubAccess({
      loadApps: async () => ({ apps: [{ ...APP, privateKey: "BAD" }], unreadableAppIds: [] }),
      github: {
        createAppOctokit: vi.fn(() => ({}) as never),
        getRepoInstallation: vi.fn(async () => {
          throw new GitHubAppAuthError("bad key");
        }),
        createInstallationToken: vi.fn() as never,
      },
    });

    await expect(access.resolveInstallation("acme", "widget")).resolves.toBeNull();
    await expect(
      access.resolveInstallation("acme", "widget", { strict: true }),
    ).rejects.toBeInstanceOf(GitHubAppAuthError);
  });

  it("never logs tokens", async () => {
    const lines: string[] = [];
    const log = {
      warn: (arg1: string | Record<string, unknown>, arg2?: string) => {
        lines.push(typeof arg1 === "string" ? arg1 : `${JSON.stringify(arg1)} ${arg2 ?? ""}`);
      },
    };
    const { access } = setup({ log });
    await access.readAccess(PROJECT, USER);
    await access.readAccess(
      { ...PROJECT, isPrivate: true },
      { id: "u1", githubAccessTokenEncrypted: "corrupt" },
    );
    const noApp = setup({ installed: false, log });
    await noApp.access.readAccess(PROJECT, USER);
    expect(lines.join("\n")).not.toMatch(/ghs_secret|gho_/u);
  });
});
