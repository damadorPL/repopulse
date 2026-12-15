import { createHash, createPrivateKey } from "node:crypto";

import { createAppAuth } from "@octokit/auth-app";
import type { Octokit } from "@octokit/rest";

import { GitHubAppInstallationError } from "./app-installation-error.js";
import {
  DEFAULT_GITHUB_RETRIES,
  DO_NOT_RETRY_STATUSES,
  GITHUB_USER_AGENT,
  instantiateOctokit,
  isGitHubHttpError,
  wrapFetchWithSignal,
} from "./client.js";
import { rethrowRateLimit, toRateLimitError } from "./git-write.js";
import { trimTrailingChar } from "./text.js";

export { GitHubAppInstallationError } from "./app-installation-error.js";

/**
 * GitHub App helpers. The App gives RepoPulse scoped write access (contents + pull
 * requests), short-lived installation tokens and bot-authored commits.
 *
 * Secrets: no error thrown from this module ever contains the private key, a JWT or an installation
 * token. Errors from the JWT signer are replaced by {@link GitHubAppAuthError} without a `cause`.
 */

export interface GitHubAppAuth {
  appId: number;
  /** PEM (PKCS#1 as GitHub generates it, or PKCS#8). Escaped `\n` sequences (env vars) are accepted. */
  privateKey: string;
}

export interface GitHubAppRequestOptions {
  /** Custom fetch implementation (tests). */
  fetch?: typeof globalThis.fetch;
  /** API base URL (default `https://api.github.com`). */
  baseUrl?: string;
  /** Per-attempt request timeout in milliseconds. */
  timeoutMs?: number;
  /** Abort signal applied to the request(s). */
  signal?: AbortSignal;
  /** Retry attempts for transient failures (defaults to 2 in production, 0 when custom `fetch` is passed). */
  retries?: number;
  /** Base backoff in ms used by `@octokit/plugin-retry` (defaults to 1000). */
  retryAfterBaseValue?: number;
}

/** The App id, key or installation was rejected (401 / bad PEM). Safe to show to the super admin. */
export class GitHubAppAuthError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "GitHubAppAuthError";
    this.status = status;
  }
}

const noop = (): void => undefined;
const MAX_APP_OCTOKIT_CACHE_SIZE = 16;
const appOctokitCache = new Map<string, Octokit>();

/**
 * Clears the cached App Octokit instances. Exported for unit tests.
 *
 * @internal
 */
export const clearAppOctokitCache = (): void => {
  appOctokitCache.clear();
};

const requestOptions = (signal: AbortSignal | undefined) => (signal ? { request: { signal } } : {});

const octokitOptions = (options: GitHubAppRequestOptions) => {
  const retries = options.retries ?? (options.fetch ? 0 : DEFAULT_GITHUB_RETRIES);
  const needsWrappedFetch =
    options.fetch !== undefined || options.timeoutMs !== undefined || options.signal !== undefined;
  const fetchFn = needsWrappedFetch
    ? wrapFetchWithSignal(options.fetch ?? globalThis.fetch, {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    : undefined;
  return {
    userAgent: GITHUB_USER_AGENT,
    log: { debug: noop, info: noop, warn: console.warn.bind(console), error: noop },
    retry: {
      enabled: retries > 0,
      retries,
      doNotRetry: DO_NOT_RETRY_STATUSES,
      ...(options.retryAfterBaseValue === undefined
        ? {}
        : { retryAfterBaseValue: options.retryAfterBaseValue }),
    },
    ...(options.baseUrl !== undefined && options.baseUrl !== ""
      ? { baseUrl: options.baseUrl }
      : {}),
    ...(fetchFn ? { request: { fetch: fetchFn } } : {}),
  };
};

const cleanPem = (privateKey: string): string => `${privateKey.replaceAll("\\n", "\n").trim()}\n`;

/** Restores escaped line breaks and checks the PEM parses, without ever echoing it. */
const normalizePrivateKey = (privateKey: string): string => {
  const pem = cleanPem(privateKey);
  try {
    createPrivateKey(pem);
  } catch {
    throw new GitHubAppAuthError("The GitHub App private key is not a valid PEM private key.");
  }
  return pem;
};

const assertAppId = (appId: number): void => {
  if (!Number.isSafeInteger(appId) || appId <= 0) {
    throw new GitHubAppAuthError("The GitHub App id must be a positive integer.");
  }
};

const appOctokitCacheKey = (
  appId: number,
  pem: string,
  options: GitHubAppRequestOptions,
): string => {
  const retries = options.retries ?? DEFAULT_GITHUB_RETRIES;
  return createHash("sha256")
    .update(
      JSON.stringify([
        appId,
        pem,
        options.baseUrl ?? null,
        options.timeoutMs ?? null,
        retries,
        options.retryAfterBaseValue ?? null,
      ]),
    )
    .digest("hex");
};

/**
 * An Octokit that authenticates as the App itself (a JWT signed with the private key, renewed by
 * `@octokit/auth-app`). Only App-level routes work with it (`/app`, `/app/installations/…`,
 * `/repos/{o}/{r}/installation`, …); repository content needs an installation token
 * ({@link createInstallationToken}).
 *
 * Instances without custom `fetch` or per-call `signal` are cached (LRU, max 16) by SHA-256 of the
 * App id, PEM and request options, reusing `@octokit/auth-app`'s internal token cache without
 * re-parsing the PEM on every call.
 */
export const createAppOctokit = (
  auth: GitHubAppAuth,
  options: GitHubAppRequestOptions = {},
): Octokit => {
  assertAppId(auth.appId);
  const canCache = options.fetch === undefined && options.signal === undefined;
  if (canCache) {
    const pem = cleanPem(auth.privateKey);
    const key = appOctokitCacheKey(auth.appId, pem, options);
    const cached = appOctokitCache.get(key);
    if (cached) {
      appOctokitCache.delete(key);
      appOctokitCache.set(key, cached);
      return cached;
    }
    const privateKey = normalizePrivateKey(auth.privateKey);
    const octokit = instantiateOctokit({
      ...octokitOptions(options),
      authStrategy: createAppAuth,
      auth: { appId: auth.appId, privateKey },
    });
    if (appOctokitCache.size >= MAX_APP_OCTOKIT_CACHE_SIZE) {
      const oldest = appOctokitCache.keys().next().value;
      if (oldest !== undefined) {
        appOctokitCache.delete(oldest);
      }
    }
    appOctokitCache.set(key, octokit);
    return octokit;
  }
  const privateKey = normalizePrivateKey(auth.privateKey);
  return instantiateOctokit({
    ...octokitOptions(options),
    authStrategy: createAppAuth,
    auth: { appId: auth.appId, privateKey },
  });
};

const SIGNING_ERROR_PATTERN =
  /universal-github-app-jwt|private\s*key|\bpem\b|pkcs|openssl|\bsign(?:er|ing)\b/iu;
const SIGNING_ERROR_NAMES = new Set(["DataError", "InvalidCharacterError", "NotSupportedError"]);

const isKeyOrSigningError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const record = error as { code?: unknown; name?: unknown; message?: unknown };
  if (
    typeof record.code === "string" &&
    (record.code.startsWith("ERR_OSSL_") || record.code.startsWith("ERR_CRYPTO_"))
  ) {
    return true;
  }
  if (typeof record.name === "string" && SIGNING_ERROR_NAMES.has(record.name)) {
    return true;
  }
  return typeof record.message === "string" && SIGNING_ERROR_PATTERN.test(record.message);
};

/**
 * Maps errors of App-authenticated calls: rate limits → `GitHubRateLimitError`, 401/403 →
 * {@link GitHubAppAuthError}, key/crypto/JWT-signing errors → {@link GitHubAppAuthError} without
 * the original error (it may describe the key). Other HTTP and transient network/timeout errors
 * are re-thrown as they are (Octokit redacts the `authorization` header).
 */
export const rethrowAppError: (error: unknown, notFound?: () => never) => never = (
  error,
  notFound,
) => {
  if (error instanceof GitHubAppAuthError || error instanceof GitHubAppInstallationError) {
    throw error;
  }
  const rateLimited = toRateLimitError(error);
  if (rateLimited) {
    throw rateLimited;
  }
  if (isGitHubHttpError(error)) {
    if (error.status === 401 || error.status === 403) {
      throw new GitHubAppAuthError(
        "GitHub rejected the App credentials. Check the App id and the private key.",
        error.status,
      );
    }
    if (error.status === 404 && notFound) {
      notFound();
    }
    if (error instanceof Error) {
      throw error;
    }
    throw Object.assign(new Error(`GitHub HTTP error ${error.status}`), error);
  }
  if (isKeyOrSigningError(error)) {
    throw new GitHubAppAuthError("Could not sign a GitHub App token with this private key.");
  }
  throw error;
};

export interface GitHubAppInfo {
  id: number;
  slug: string;
  name: string;
  clientId: string | null;
  owner: string | null;
  htmlUrl: string;
}

interface AppData {
  id: number;
  slug?: string;
  name: string;
  client_id?: string | null;
  owner?: { login?: string | null } | null;
  html_url: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const parseAppData = (raw: unknown): AppData | null => {
  if (
    !isRecord(raw) ||
    typeof raw.id !== "number" ||
    typeof raw.name !== "string" ||
    typeof raw.html_url !== "string"
  ) {
    return null;
  }
  const owner = isRecord(raw.owner)
    ? { login: typeof raw.owner.login === "string" ? raw.owner.login : null }
    : null;
  return {
    id: raw.id,
    ...(typeof raw.slug === "string" ? { slug: raw.slug } : {}),
    name: raw.name,
    client_id: typeof raw.client_id === "string" ? raw.client_id : null,
    owner,
    html_url: raw.html_url,
  };
};

const mapApp = (data: AppData): GitHubAppInfo => ({
  id: data.id,
  slug: data.slug ?? "",
  name: data.name,
  clientId: data.client_id ?? null,
  owner: data.owner?.login ?? null,
  htmlUrl: data.html_url,
});

/**
 * `GET /app` with the App JWT: validates the id + key pair (manual setup form) and returns the
 * App's public data. Throws {@link GitHubAppAuthError} on a bad key or id (GitHub answers 401 for a
 * JWT whose `iss` doesn't match the key, and 404 when the App doesn't exist).
 */
export const getAuthenticatedApp = async (
  auth: GitHubAppAuth,
  options: GitHubAppRequestOptions = {},
): Promise<GitHubAppInfo> => {
  const octokit = createAppOctokit(auth, options);
  try {
    const response = await octokit.request("GET /app", requestOptions(options.signal));
    const appData = parseAppData(response.data);
    if (!appData) {
      throw new GitHubAppAuthError("GitHub returned no App for these credentials.");
    }
    return mapApp(appData);
  } catch (error) {
    rethrowAppError(error, () => {
      throw new GitHubAppAuthError("No GitHub App matches this App id and private key.", 404);
    });
  }
};

export interface ConvertedAppManifest {
  id: number;
  slug: string;
  name: string;
  clientId: string;
  clientSecret: string;
  pem: string;
  webhookSecret: string | null;
  owner: string | null;
  htmlUrl: string;
}

/**
 * Completes the manifest flow: `POST /app-manifests/{code}/conversions` (unauthenticated; the code is
 * single-use and expires after one hour). The result contains the App's secrets: encrypt before storing.
 */
export const convertAppManifest = async (
  code: string,
  options: GitHubAppRequestOptions = {},
): Promise<ConvertedAppManifest> => {
  if (!/^[A-Za-z0-9_-]{1,200}$/u.test(code)) {
    throw new GitHubAppAuthError("The GitHub App manifest code is malformed.");
  }
  const octokit = instantiateOctokit(octokitOptions(options));
  try {
    const response = await octokit.request("POST /app-manifests/{code}/conversions", {
      code,
      ...requestOptions(options.signal),
    });
    const appData = parseAppData(response.data);
    if (
      !appData ||
      !isRecord(response.data) ||
      typeof response.data.client_id !== "string" ||
      typeof response.data.client_secret !== "string" ||
      typeof response.data.pem !== "string"
    ) {
      throw new GitHubAppAuthError(
        "GitHub returned an incomplete App manifest conversion payload.",
      );
    }
    return {
      ...mapApp(appData),
      clientId: response.data.client_id,
      clientSecret: response.data.client_secret,
      pem: response.data.pem,
      webhookSecret:
        typeof response.data.webhook_secret === "string" ? response.data.webhook_secret : null,
    };
  } catch (error) {
    if (isGitHubHttpError(error) && (error.status === 404 || error.status === 422)) {
      throw new GitHubAppAuthError(
        "GitHub did not accept the App manifest code. It is single-use and expires after an hour; start again.",
        error.status,
      );
    }
    rethrowRateLimit(error);
  }
};

/**
 * `GET /repos/{owner}/{repo}/installation` (App JWT). `null` when the App is not installed on the
 * repository (404).
 */
export const getRepoInstallation = async (
  auth: GitHubAppAuth,
  owner: string,
  repo: string,
  options: GitHubAppRequestOptions & { octokit?: Octokit } = {},
): Promise<{ installationId: number; accountLogin: string } | null> => {
  const octokit = options.octokit ?? createAppOctokit(auth, options);
  try {
    const response = await octokit.request("GET /repos/{owner}/{repo}/installation", {
      owner,
      repo,
      ...requestOptions(options.signal),
    });
    const account = response.data.account as { login?: string; slug?: string } | null;
    return {
      installationId: response.data.id,
      accountLogin: account?.login ?? account?.slug ?? owner,
    };
  } catch (error) {
    if (isGitHubHttpError(error) && error.status === 404) {
      return null;
    }
    rethrowAppError(error);
  }
};

export type InstallationPermissions = Partial<
  Record<"contents" | "pull_requests" | "metadata", "read" | "write">
>;

/**
 * `POST /app/installations/{id}/access_tokens`, narrowed to `repositoryIds` and `permissions`
 * (GitHub rejects permissions the installation wasn't granted with 422). Tokens live one hour;
 * never store or log them.
 */
export const createInstallationToken = async (
  auth: GitHubAppAuth,
  installationId: number,
  opts: { repositoryIds: number[]; permissions: InstallationPermissions },
  options: GitHubAppRequestOptions & { octokit?: Octokit } = {},
): Promise<{ token: string; expiresAt: Date }> => {
  const octokit = options.octokit ?? createAppOctokit(auth, options);
  try {
    const response = await octokit.request(
      "POST /app/installations/{installation_id}/access_tokens",
      {
        installation_id: installationId,
        repository_ids: opts.repositoryIds,
        permissions: opts.permissions,
        ...requestOptions(options.signal),
      },
    );
    return { token: response.data.token, expiresAt: new Date(response.data.expires_at) };
  } catch (error) {
    if (isGitHubHttpError(error)) {
      if (error.status === 404) {
        throw new GitHubAppInstallationError("The GitHub App installation no longer exists.", 404);
      }
      if (error.status === 422) {
        throw new GitHubAppInstallationError(
          "The GitHub App installation does not cover this repository or lacks the requested permissions.",
          422,
        );
      }
      if (error.status === 403 && !toRateLimitError(error)) {
        throw new GitHubAppInstallationError(
          "The GitHub App installation is suspended or not allowed to create this token.",
          403,
        );
      }
    }
    rethrowAppError(error);
  }
};

export type CollaboratorPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

const asPermission = (value: unknown): CollaboratorPermission | null => {
  switch (value) {
    case "admin":
    case "maintain":
    case "write":
    case "triage":
    case "read":
    case "none": {
      return value;
    }
    default: {
      return null;
    }
  }
};

/**
 * `GET /repos/{owner}/{repo}/collaborators/{username}/permission`. Uses `role_name` (which tells
 * `maintain` and `triage` apart from `write` / `read`); a custom organization role falls back to the
 * base `permission`. `null` when GitHub answers 404 (unknown user or no access to the repository).
 */
export const getCollaboratorPermission = async (
  octokit: Octokit,
  owner: string,
  repo: string,
  username: string,
  options: { signal?: AbortSignal } = {},
): Promise<CollaboratorPermission | null> => {
  try {
    const response = await octokit.request(
      "GET /repos/{owner}/{repo}/collaborators/{username}/permission",
      {
        owner,
        repo,
        username,
        ...requestOptions(options.signal),
      },
    );
    const data = response.data as { permission?: string; role_name?: string };
    return asPermission(data.role_name) ?? asPermission(data.permission) ?? "none";
  } catch (error) {
    if (isGitHubHttpError(error) && error.status === 404) {
      return null;
    }
    rethrowRateLimit(error);
  }
};

const WRITE_PERMISSIONS: ReadonlySet<CollaboratorPermission> = new Set([
  "write",
  "maintain",
  "admin",
]);
const READ_PERMISSIONS: ReadonlySet<CollaboratorPermission> = new Set([
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
]);

/** `write` = write | maintain | admin; `read` = read | triage | write | maintain | admin. */
export const permissionAtLeast = (
  permission: CollaboratorPermission | null,
  min: "read" | "write",
): boolean => {
  if (!permission) {
    return false;
  }
  return (min === "write" ? WRITE_PERMISSIONS : READ_PERMISSIONS).has(permission);
};

/**
 * Where users install the App.
 *
 * GitHub can pre-select a repository only together with the account it belongs to:
 * `/apps/<slug>/installations/new/permissions?suggested_target_id=<accountId>&repository_ids[]=<repoId>`
 * (the account is the repository owner's numeric user / organization id). Without `targetId`,
 * `repository_ids` would be ignored, so the plain `/installations/new` (account picker) is returned.
 */
export const installUrl = (slug: string, githubRepoId?: number, targetId?: number): string => {
  const base = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
  if (targetId === undefined || !Number.isSafeInteger(targetId) || targetId <= 0) {
    return base;
  }
  const params = new URLSearchParams({ suggested_target_id: String(targetId) });
  if (githubRepoId !== undefined && Number.isSafeInteger(githubRepoId) && githubRepoId > 0) {
    params.append("repository_ids[]", String(githubRepoId));
  }
  return `${base}/permissions?${params.toString()}`;
};

/** GitHub's App name limit. */
const GITHUB_APP_NAME_MAX_LENGTH = 34;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const truncateName = (name: string): string => {
  const chars = [...GRAPHEME_SEGMENTER.segment(name.trim())].map((item) => item.segment);
  return chars.length <= GITHUB_APP_NAME_MAX_LENGTH
    ? chars.join("")
    : chars.slice(0, GITHUB_APP_NAME_MAX_LENGTH).join("").trimEnd();
};

/** "RepoPulse (<host>)", with the host cut so the whole name fits in 34 characters. */
export const defaultAppName = (appBaseUrl: string): string => {
  const { host } = new URL(appBaseUrl);
  const room = GITHUB_APP_NAME_MAX_LENGTH - "RepoPulse ()".length;
  return `RepoPulse (${host.length <= room ? host : host.slice(0, room)})`;
};

/** Builds the GitHub App creation manifest (`POST https://github.com/settings/apps/new`, form field `manifest`). */
export const buildAppManifest = (opts: {
  appBaseUrl: string;
  name?: string;
}): Record<string, unknown> => {
  const base = trimTrailingChar(opts.appBaseUrl.trim(), "/");
  const parsed = new URL(base);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("APP_BASE_URL must be an http(s) URL.");
  }
  const trimmedName = opts.name?.trim();
  const name =
    trimmedName !== undefined && trimmedName !== ""
      ? truncateName(trimmedName)
      : defaultAppName(base);
  return {
    name,
    url: base,
    redirect_url: `${base}/api/github-app/manifest/callback`,
    setup_url: `${base}/dependencies?installed=1`,
    setup_on_update: true,
    public: true,
    hook_attributes: { url: `${base}/api/github-app/webhook`, active: false },
    default_permissions: { metadata: "read", contents: "write", pull_requests: "write" },
    default_events: ["push", "pull_request"],
  };
};

/** GitHub logins: alphanumerics and single hyphens, no leading / trailing hyphen, at most 39 characters. */
const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/u;

const isValidGitHubLogin = (login: string): boolean => GITHUB_LOGIN_PATTERN.test(login);

/**
 * Target of the manifest form: the personal account (`/settings/apps/new`) or an organization
 * (`/organizations/<org>/settings/apps/new`). Throws on an invalid organization login.
 */
export const appManifestFormUrl = (state: string, organization?: string): string => {
  const query = `state=${encodeURIComponent(state)}`;
  const org = organization?.trim();
  if (org === undefined || org === "") {
    return `https://github.com/settings/apps/new?${query}`;
  }
  if (!isValidGitHubLogin(org)) {
    throw new Error("The organization name is not a valid GitHub login.");
  }
  return `https://github.com/organizations/${org}/settings/apps/new?${query}`;
};

/** `GET /user/{account_id}`: the current login of a GitHub user id (logins can change). `null` on 404. */
export const getUserLoginById = async (
  octokit: Octokit,
  githubId: string | number,
  options: { signal?: AbortSignal } = {},
): Promise<string | null> => {
  const id = String(githubId);
  if (!/^\d{1,20}$/u.test(id)) {
    return null;
  }
  try {
    const response = await octokit.request("GET /user/{account_id}", {
      account_id: Number(id),
      ...requestOptions(options.signal),
    });
    return (response.data as { login?: string }).login ?? null;
  } catch (error) {
    if (isGitHubHttpError(error) && error.status === 404) {
      return null;
    }
    rethrowRateLimit(error);
  }
};
