import { createHash } from "node:crypto";

import { decryptToken } from "@repopulse/db";
import type { LoadedGitHubApps } from "@repopulse/db";
import { GitHubAppAuthError, GitHubAppInstallationError } from "@repopulse/github";
import type { GitHubAppAuth, InstallationPermissions } from "@repopulse/github";

import { defaultGitHubApi } from "./github-api.js";
import type { GitHubApi, Octokit } from "./github-api.js";
import { createLogger } from "./logger.js";
import type { ServiceLogger } from "./logger.js";

const log = createLogger("github-access");

/**
 * GitHub credentials of the deps-worker:
 * - the GitHub Apps (settings loaded via `loadApps`, cached for 15 s in the worker process so Admin changes apply without a restart);
 * - installation tokens narrowed to one repository, cached **in memory only** until 5 minutes before they expire,
 *   never stored or logged;
 * - the read-token fallback chain for scans: App installation → the owner's OAuth token → anonymous.
 */

/** Tokens are reused until this long before `expiresAt`. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

const MAX_CACHED_APP_OCTOKITS = 64;

export const PRIVATE_WITHOUT_APP_MESSAGE = "Install the GitHub App to check private repositories";

const READ_PERMISSIONS: InstallationPermissions = { contents: "read", pull_requests: "read" };
const WRITE_PERMISSIONS: InstallationPermissions = { contents: "write", pull_requests: "write" };

export interface AppContext {
  auth: GitHubAppAuth;
  slug: string;
  owner: string | null;
}

export interface ReadCandidate {
  source: "app" | "oauth" | "anonymous";
  token: string | undefined;
}

export type ReadAccess =
  | {
      kind: "ok";
      candidates: ReadCandidate[];
      installationId: number | null;
      app: AppContext | null;
    }
  | { kind: "private-without-app"; message: string };

export interface AccessProject {
  owner: string;
  name: string;
  githubRepoId: bigint | number;
  isPrivate: boolean;
  githubAppId?: number | null;
}

export interface AccessUser {
  id: string;
  githubAccessTokenEncrypted: string | null;
}

export interface GitHubAccessOptions {
  loadApps: () => Promise<LoadedGitHubApps>;
  github?: Pick<GitHubApi, "createAppOctokit" | "getRepoInstallation" | "createInstallationToken">;
  decrypt?: (encrypted: string) => string;
  now?: () => number;
  log?: Pick<ServiceLogger, "warn">;
}

/**
 * Orders configured GitHub Apps for a repository:
 * 1. Pinned/remembered `preferredAppId` (if any)
 * 2. Apps whose `owner` matches `repoOwner` (case-insensitive)
 * 3. Remaining Apps in their existing order.
 */
export const orderApps = <T extends { auth: { appId: number }; owner: string | null }>(
  apps: readonly T[],
  repoOwner: string,
  preferredAppId?: number | null,
): T[] => {
  if (apps.length <= 1) {
    return [...apps];
  }
  const normalizedOwner = repoOwner.toLowerCase();
  const preferred: T[] = [];
  const ownerMatched: T[] = [];
  const others: T[] = [];
  for (const app of apps) {
    if (
      preferredAppId !== null &&
      preferredAppId !== undefined &&
      app.auth.appId === preferredAppId
    ) {
      preferred.push(app);
    } else if (app.owner !== null && app.owner.toLowerCase() === normalizedOwner) {
      ownerMatched.push(app);
    } else {
      others.push(app);
    }
  }
  return [...preferred, ...ownerMatched, ...others];
};

export class GitHubAccess {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly appOctokits = new Map<string, Octokit>();
  private readonly options: GitHubAccessOptions;
  private readonly github: NonNullable<GitHubAccessOptions["github"]>;
  private readonly decrypt: (encrypted: string) => string;
  private readonly now: () => number;
  private readonly log: Pick<ServiceLogger, "warn">;
  private lastWarnedUnreadableKey = "";

  constructor(options: GitHubAccessOptions) {
    this.options = options;
    this.github = options.github ?? defaultGitHubApi;
    this.decrypt = options.decrypt ?? decryptToken;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? log;
  }

  /** Configured Apps whose private keys are readable (in creation order). */
  async apps(): Promise<AppContext[]> {
    const loaded = await this.options.loadApps();
    if (loaded.unreadableAppIds.length > 0) {
      const key = loaded.unreadableAppIds.join(",");
      if (key !== this.lastWarnedUnreadableKey) {
        this.lastWarnedUnreadableKey = key;
        this.log.warn(
          `GitHub App key(s) unreadable for App ID(s) ${key} (was TOKEN_ENCRYPTION_KEY changed?)`,
        );
      }
    } else {
      this.lastWarnedUnreadableKey = "";
    }
    return loaded.apps.map((settings) => ({
      auth: { appId: settings.appId, privateKey: settings.privateKey },
      slug: settings.slug,
      owner: settings.owner,
    }));
  }

  private appOctokit(app: AppContext): Octokit {
    // Keyed by a hash of id + key: multiple Apps coexist in the cache, and key rotations get a new client.
    const key = createHash("sha256")
      .update(`${app.auth.appId}\0${app.auth.privateKey}`)
      .digest("hex");
    let octokit = this.appOctokits.get(key);
    if (!octokit) {
      octokit = this.github.createAppOctokit(app.auth);
      if (this.appOctokits.size >= MAX_CACHED_APP_OCTOKITS) {
        const oldestKey = this.appOctokits.keys().next().value;
        if (oldestKey !== undefined) {
          this.appOctokits.delete(oldestKey);
        }
      }
      this.appOctokits.set(key, octokit);
    }
    return octokit;
  }

  /**
   * Finds the first configured App installed on `owner/name` (prioritizing `preferredAppId`, then
   * Apps owned by `owner`). Returns `null` if no App is installed. When `strict` is true and no
   * App matched while at least one threw `GitHubAppAuthError`, rethrows the first auth error so PR
   * mode is not erroneously revoked.
   */
  async resolveInstallation(
    owner: string,
    name: string,
    options: { preferredAppId?: number | null | undefined; strict?: boolean } = {},
  ): Promise<{ app: AppContext; installationId: number } | null> {
    const ordered = orderApps(await this.apps(), owner, options.preferredAppId);
    let firstAuthError: GitHubAppAuthError | null = null;
    for (const app of ordered) {
      try {
        const found = await this.github.getRepoInstallation(app.auth, owner, name, {
          octokit: this.appOctokit(app),
        });
        if (found) {
          return { app, installationId: found.installationId };
        }
      } catch (error) {
        if (error instanceof GitHubAppAuthError) {
          this.log.warn(
            `GitHub App ${app.slug} (${app.auth.appId}) credentials rejected: ${error.message}`,
          );
          firstAuthError ??= error;
          continue;
        }
        throw error;
      }
    }
    if (options.strict === true && firstAuthError !== null) {
      throw firstAuthError;
    }
    return null;
  }

  /** An installation token for one repository (`read` = contents + pull requests read; `write` = both write). */
  async installationToken(
    app: AppContext,
    installationId: number,
    githubRepoId: bigint | number,
    scope: "read" | "write",
  ): Promise<string> {
    const key = `${app.auth.appId}:${installationId}:${String(githubRepoId)}:${scope}`;
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) {
      return cached.token;
    }
    const { token, expiresAt } = await this.github.createInstallationToken(
      app.auth,
      installationId,
      {
        repositoryIds: [Number(githubRepoId)],
        permissions: scope === "read" ? READ_PERMISSIONS : WRITE_PERMISSIONS,
      },
      { octokit: this.appOctokit(app) },
    );
    this.tokens.set(key, { token, expiresAt: expiresAt.getTime() });
    return token;
  }

  /** Forgets cached tokens of an installation (after GitHub rejected one). */
  invalidate(installationId: number): void {
    for (const key of this.tokens.keys()) {
      if (key.split(":")[1] === String(installationId)) {
        this.tokens.delete(key);
      }
    }
  }

  /** Number of cached tokens (tests). */
  get cachedTokenCount(): number {
    return this.tokens.size;
  }

  /**
   * Read credentials for a scan, best first. With an App installed on the repository: only its installation token.
   * Otherwise the owner's decryptable OAuth token, then anonymous; a private repository without an installed App gets
   * `private-without-app` (user-safe message, no retry).
   */
  async readAccess(project: AccessProject, user: AccessUser): Promise<ReadAccess> {
    const matched = await this.resolveInstallation(project.owner, project.name, {
      preferredAppId: project.githubAppId,
    });
    if (matched) {
      try {
        const token = await this.installationToken(
          matched.app,
          matched.installationId,
          project.githubRepoId,
          "read",
        );
        return {
          kind: "ok",
          candidates: [{ source: "app", token }],
          installationId: matched.installationId,
          app: matched.app,
        };
      } catch (error) {
        if (!(error instanceof GitHubAppInstallationError)) {
          throw error;
        }
        this.log.warn(`${project.owner}/${project.name}: ${error.message}`);
      }
    }
    if (project.isPrivate) {
      return { kind: "private-without-app", message: PRIVATE_WITHOUT_APP_MESSAGE };
    }

    const candidates: ReadCandidate[] = [];
    if (user.githubAccessTokenEncrypted !== null && user.githubAccessTokenEncrypted.length > 0) {
      try {
        candidates.push({ source: "oauth", token: this.decrypt(user.githubAccessTokenEncrypted) });
      } catch {
        this.log.warn(
          { userId: user.id },
          `could not decrypt the GitHub token of user ${user.id}; reading anonymously`,
        );
      }
    }
    candidates.push({ source: "anonymous", token: undefined });
    return { kind: "ok", candidates, installationId: null, app: null };
  }
}
