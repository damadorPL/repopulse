import { afterEach, describe, expect, it, vi } from "vitest";

import { GitHubAppKeyUnreadableError } from "@repopulse/db";
import { GitHubAppAuthError, GitHubAppInstallationError } from "@repopulse/github";

import {
  GitHubAccess,
  PRIVATE_WITHOUT_APP_MESSAGE,
  TOKEN_REFRESH_MARGIN_MS,
} from "./github-access.js";

const APP = {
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
    app?: typeof APP | null | Error;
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
    loadApp: async () => {
      if (options.app instanceof Error) {
        throw options.app;
      }
      return options.app === undefined ? APP : options.app;
    },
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
  const app = await access.app();
  if (app === null) {
    throw new Error("Expected GitHub App context");
  }
  return app;
};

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
    const noApp = setup({ app: null });
    await expect(
      noApp.access.readAccess(PROJECT, { id: "u1", githubAccessTokenEncrypted: "corrupt" }),
    ).resolves.toMatchObject({
      candidates: [{ source: "anonymous", token: undefined }],
    });
  });

  it("refuses a private repository without the App (no retry, user-safe message)", async () => {
    for (const ctx of [
      setup({ app: null }),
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

  it("treats an undecryptable App key as no App", async () => {
    const { access } = setup({ app: new GitHubAppKeyUnreadableError() });
    await expect(access.app()).resolves.toBeNull();
  });

  it("caches appOctokit and recreates it on key rotation", async () => {
    let privateKey = "PEM-1";
    const createAppOctokit = vi.fn(() => ({}) as never);
    const getRepoInstallation = vi.fn(async () => ({ installationId: 9, accountLogin: "acme" }));
    const access = new GitHubAccess({
      loadApp: async () => ({ ...APP, privateKey }),
      github: {
        createAppOctokit,
        getRepoInstallation,
        createInstallationToken: vi.fn() as never,
      },
    });

    const app1 = await requireApp(access);
    await expect(access.installation(app1, "acme", "widget")).resolves.toBe(9);
    await expect(access.installation(app1, "acme", "widget")).resolves.toBe(9);
    expect(createAppOctokit).toHaveBeenCalledOnce();

    // Key rotation creates a new App Octokit and evicts the previous one
    privateKey = "PEM-2";
    const app2 = await requireApp(access);
    await expect(access.installation(app2, "acme", "widget")).resolves.toBe(9);
    expect(createAppOctokit).toHaveBeenCalledTimes(2);
  });

  it("returns null on GitHubAppAuthError unless strict is true", async () => {
    const access = new GitHubAccess({
      loadApp: async () => ({ ...APP, privateKey: "BAD" }),
      github: {
        createAppOctokit: vi.fn(() => ({}) as never),
        getRepoInstallation: vi.fn(async () => {
          throw new GitHubAppAuthError("bad key");
        }),
        createInstallationToken: vi.fn() as never,
      },
    });

    const appBad = await requireApp(access);
    await expect(access.installation(appBad, "acme", "widget")).resolves.toBeNull();
    await expect(
      access.installation(appBad, "acme", "widget", { strict: true }),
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
