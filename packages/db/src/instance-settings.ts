import { decryptToken } from "./crypto.js";
import type { PrismaClient } from "./generated/prisma/client.js";
import { GitHubAppKeyUnreadableError } from "./github-app-key-unreadable-error.js";

export { GitHubAppKeyUnreadableError } from "./github-app-key-unreadable-error.js";

/** `InstanceSettings` has a single row. */
export const INSTANCE_SETTINGS_ID = 1;

/** The SMTP columns of `InstanceSettings` (Admin → Email). */
export const SMTP_SETTINGS_SELECT = {
  smtpHost: true,
  smtpPort: true,
  smtpSecure: true,
  smtpUser: true,
  smtpPasswordEncrypted: true,
  smtpFrom: true,
} as const;

/** SMTP settings with the password decrypted. Server-side only: never send this to the browser. */
export interface DecryptedSmtpSettings {
  smtpHost: string | null;
  smtpPort: number;
  smtpSecure: boolean | null;
  smtpUser: string | null;
  smtpPassword: string | null;
  smtpFrom: string | null;
}

/** The stored SMTP password can't be decrypted, usually because `TOKEN_ENCRYPTION_KEY` changed. */
export class SmtpPasswordUnreadableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      "The saved SMTP password can't be decrypted (was TOKEN_ENCRYPTION_KEY changed?). The super admin can re-enter it in Admin → Email.",
      options,
    );
    this.name = "SmtpPasswordUnreadableError";
  }
}

/**
 * Reads the SMTP settings, or `null` when the settings row doesn't exist yet.
 * Throws {@link SmtpPasswordUnreadableError} when a stored password can't be decrypted.
 */
export const loadSmtpSettings = async (
  client: Pick<PrismaClient, "instanceSettings">,
): Promise<DecryptedSmtpSettings | null> => {
  const row = await client.instanceSettings.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: SMTP_SETTINGS_SELECT,
  });
  if (!row) {
    return null;
  }
  const { smtpPasswordEncrypted, ...rest } = row;
  let smtpPassword: string | null = null;
  if (smtpPasswordEncrypted !== null && smtpPasswordEncrypted !== "") {
    try {
      smtpPassword = decryptToken(smtpPasswordEncrypted);
    } catch (error) {
      throw new SmtpPasswordUnreadableError({ cause: error });
    }
  }
  return { ...rest, smtpPassword };
};

/** The release history columns of `InstanceSettings` (Admin → Release history). */
const BACKFILL_SETTINGS_SELECT = {
  backfillDefaultTarget: true,
  backfillMaxAgeDays: true,
  backfillHardCap: true,
  backfillMinQuota: true,
  backfillDeepStep: true,
  backfillDeepCooldownMinutes: true,
} as const;

/**
 * Admin overrides of the release history settings, keyed like `BackfillConfig` in `@repopulse/queue`
 * (merge them with `applyBackfillOverrides`). `null` = keep the environment / default value.
 */
export interface BackfillSettingsOverrides {
  defaultTarget: number | null;
  maxAgeDays: number | null;
  hardCap: number | null;
  minQuota: number | null;
  deepStep: number | null;
  deepCooldownMinutes: number | null;
}

export const NO_BACKFILL_OVERRIDES: BackfillSettingsOverrides = {
  defaultTarget: null,
  maxAgeDays: null,
  hardCap: null,
  minQuota: null,
  deepStep: null,
  deepCooldownMinutes: null,
};

const mapBackfillOverrides = (row: {
  backfillDefaultTarget: number | null;
  backfillMaxAgeDays: number | null;
  backfillHardCap: number | null;
  backfillMinQuota: number | null;
  backfillDeepStep: number | null;
  backfillDeepCooldownMinutes: number | null;
}): BackfillSettingsOverrides => ({
  defaultTarget: row.backfillDefaultTarget,
  maxAgeDays: row.backfillMaxAgeDays,
  hardCap: row.backfillHardCap,
  minQuota: row.backfillMinQuota,
  deepStep: row.backfillDeepStep,
  deepCooldownMinutes: row.backfillDeepCooldownMinutes,
});

/** Reads the admin overrides; all `null` when the settings row doesn't exist yet. */
export const loadBackfillOverrides = async (
  client: Pick<PrismaClient, "instanceSettings">,
): Promise<BackfillSettingsOverrides> => {
  const row = await client.instanceSettings.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: BACKFILL_SETTINGS_SELECT,
  });
  if (!row) {
    return { ...NO_BACKFILL_OVERRIDES };
  }
  return mapBackfillOverrides(row);
};

/** The polling schedule column of `InstanceSettings` (Admin → Polling & history). */
const POLL_SETTINGS_SELECT = {
  pollIntervalMinutes: true,
} as const;

/** Reads the admin poll interval override in minutes, or `null` when unset or missing. */
export const loadPollIntervalOverride = async (
  client: Pick<PrismaClient, "instanceSettings">,
): Promise<number | null> => {
  const row = await client.instanceSettings.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: POLL_SETTINGS_SELECT,
  });
  return row?.pollIntervalMinutes ?? null;
};

/** The columns of `GitHubApp` (Admin → GitHub App). */
export const GITHUB_APP_SELECT = {
  id: true,
  appId: true,
  slug: true,
  clientId: true,
  owner: true,
  privateKeyEncrypted: true,
  webhookSecretEncrypted: true,
  createdAt: true,
} as const;

/** GitHub App settings with the key and the webhook secret decrypted. Server-side only: never send to the browser. */
export interface DecryptedGitHubAppSettings {
  id: string;
  appId: number;
  slug: string;
  clientId: string | null;
  owner: string | null;
  /** PEM private key. */
  privateKey: string;
  webhookSecret: string | null;
}

export interface LoadedGitHubApps {
  apps: DecryptedGitHubAppSettings[];
  unreadableAppIds: number[];
}

interface GitHubAppSecretRow {
  id: string;
  appId: number;
  slug: string;
  clientId: string | null;
  owner: string | null;
  privateKeyEncrypted: string;
  webhookSecretEncrypted: string | null;
}

const decryptGitHubAppRow = (row: GitHubAppSecretRow): DecryptedGitHubAppSettings => {
  if (row.slug.length === 0 || row.privateKeyEncrypted.length === 0) {
    throw new GitHubAppKeyUnreadableError();
  }
  try {
    return {
      id: row.id,
      appId: row.appId,
      slug: row.slug,
      clientId: row.clientId,
      owner: row.owner,
      privateKey: decryptToken(row.privateKeyEncrypted),
      webhookSecret:
        row.webhookSecretEncrypted !== null && row.webhookSecretEncrypted !== ""
          ? decryptToken(row.webhookSecretEncrypted)
          : null,
    };
  } catch (error) {
    throw new GitHubAppKeyUnreadableError({ cause: error });
  }
};

/**
 * Reads all configured GitHub Apps ordered by creation time. If an individual App's key or webhook
 * secret cannot be decrypted (e.g. `TOKEN_ENCRYPTION_KEY` changed), its `appId` is returned in
 * `unreadableAppIds` instead of blocking other configured Apps.
 */
export const loadGitHubApps = async (
  client: Pick<PrismaClient, "gitHubApp">,
): Promise<LoadedGitHubApps> => {
  const rows = await client.gitHubApp.findMany({
    select: GITHUB_APP_SELECT,
    orderBy: [{ createdAt: "asc" }, { appId: "asc" }],
  });
  const apps: DecryptedGitHubAppSettings[] = [];
  const unreadableAppIds: number[] = [];
  for (const row of rows) {
    try {
      apps.push(decryptGitHubAppRow(row));
    } catch (error) {
      if (error instanceof GitHubAppKeyUnreadableError) {
        unreadableAppIds.push(row.appId);
      } else {
        throw error;
      }
    }
  }
  return { apps, unreadableAppIds };
};

/**
 * Reads one GitHub App by its GitHub `appId`, or `null` when it does not exist.
 * Throws {@link GitHubAppKeyUnreadableError} when the App's stored secret can't be decrypted.
 */
export const loadGitHubAppByAppId = async (
  client: Pick<PrismaClient, "gitHubApp">,
  appId: number,
): Promise<DecryptedGitHubAppSettings | null> => {
  const row = await client.gitHubApp.findUnique({
    where: { appId },
    select: GITHUB_APP_SELECT,
  });
  if (!row) {
    return null;
  }
  return decryptGitHubAppRow(row);
};

/** Select for the GitHub App webhook endpoint (`GitHubApp` webhook verification secrets). */
const GITHUB_APP_WEBHOOK_SELECT = {
  appId: true,
  webhookSecretEncrypted: true,
} as const;

export interface GitHubAppWebhookSettings {
  depsEnabled: boolean;
  apps: Array<{ appId: number; webhookSecret: string | null }>;
  unreadableAppIds: number[];
}

/**
 * Loads `depsEnabled` and all GitHub App webhook secrets. Unreadable secrets are recorded in
 * `unreadableAppIds` so one broken App does not block deliveries for other healthy Apps.
 */
export const loadGitHubAppWebhookSettings = async (
  client: Pick<PrismaClient, "instanceSettings" | "gitHubApp">,
): Promise<GitHubAppWebhookSettings> => {
  const [settingsRow, appRows] = await Promise.all([
    client.instanceSettings.findUnique({
      where: { id: INSTANCE_SETTINGS_ID },
      select: { depsEnabled: true },
    }),
    client.gitHubApp.findMany({
      select: GITHUB_APP_WEBHOOK_SELECT,
      orderBy: [{ createdAt: "asc" }, { appId: "asc" }],
    }),
  ]);
  const depsEnabled = settingsRow?.depsEnabled ?? false;
  const apps: Array<{ appId: number; webhookSecret: string | null }> = [];
  const unreadableAppIds: number[] = [];
  for (const row of appRows) {
    if (row.webhookSecretEncrypted === null || row.webhookSecretEncrypted === "") {
      apps.push({ appId: row.appId, webhookSecret: null });
      continue;
    }
    try {
      apps.push({ appId: row.appId, webhookSecret: decryptToken(row.webhookSecretEncrypted) });
    } catch {
      unreadableAppIds.push(row.appId);
    }
  }
  return { depsEnabled, apps, unreadableAppIds };
};

/** Whether the Dependencies module is enabled (Admin → Dependencies). `false` when the settings row doesn't exist. */
export const loadDepsEnabled = async (
  client: Pick<PrismaClient, "instanceSettings">,
): Promise<boolean> => {
  const row = await client.instanceSettings.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: { depsEnabled: true },
  });
  return row?.depsEnabled ?? false;
};

/** Default dependency check interval in hours (Admin → Dependencies), or `null` when unset or missing. */
export const loadDepsDefaultScanIntervalHours = async (
  client: Pick<PrismaClient, "instanceSettings">,
): Promise<number | null> => {
  const row = await client.instanceSettings.findUnique({
    where: { id: INSTANCE_SETTINGS_ID },
    select: { depsDefaultScanIntervalHours: true },
  });
  return row?.depsDefaultScanIntervalHours ?? null;
};

/** Combined select for the Admin overview page (`/admin`) to read instance settings in one query. */
const ADMIN_OVERVIEW_SETTINGS_SELECT = {
  publicRegistration: true,
  depsEnabled: true,
  ...SMTP_SETTINGS_SELECT,
  ...BACKFILL_SETTINGS_SELECT,
  ...POLL_SETTINGS_SELECT,
} as const;

/** Safe admin-overview snapshot (never exposes encrypted secret strings). */
export interface AdminSettingsSnapshot {
  publicRegistration: boolean;
  depsEnabled: boolean;
  smtp: {
    host: string | null;
    port: number;
    secure: boolean | null;
    user: string | null;
    hasPassword: boolean;
    from: string | null;
  };
  backfillOverrides: BackfillSettingsOverrides;
  pollIntervalMinutes: number | null;
  githubApps: {
    count: number;
    apps: Array<{
      appId: number;
      slug: string;
      owner: string | null;
      keyReadable: boolean;
    }>;
  };
}

const canDecrypt = (value: string): boolean => {
  try {
    decryptToken(value);
    return true;
  } catch {
    return false;
  }
};

/** Reads all instance settings and configured GitHub Apps needed by the Admin overview page. */
export const loadAdminSettingsSnapshot = async (
  client: Pick<PrismaClient, "instanceSettings" | "gitHubApp">,
): Promise<AdminSettingsSnapshot> => {
  const [row, appRows] = await Promise.all([
    client.instanceSettings.findUnique({
      where: { id: INSTANCE_SETTINGS_ID },
      select: ADMIN_OVERVIEW_SETTINGS_SELECT,
    }),
    client.gitHubApp.findMany({
      select: {
        appId: true,
        slug: true,
        owner: true,
        privateKeyEncrypted: true,
      },
      orderBy: [{ createdAt: "asc" }, { appId: "asc" }],
    }),
  ]);
  const githubApps = {
    count: appRows.length,
    apps: appRows.map((app) => ({
      appId: app.appId,
      slug: app.slug,
      owner: app.owner,
      keyReadable: app.privateKeyEncrypted !== "" && canDecrypt(app.privateKeyEncrypted),
    })),
  };
  if (!row) {
    return {
      publicRegistration: true,
      depsEnabled: false,
      smtp: {
        host: null,
        port: 587,
        secure: null,
        user: null,
        hasPassword: false,
        from: null,
      },
      backfillOverrides: { ...NO_BACKFILL_OVERRIDES },
      pollIntervalMinutes: null,
      githubApps,
    };
  }
  return {
    publicRegistration: row.publicRegistration,
    depsEnabled: row.depsEnabled,
    smtp: {
      host: row.smtpHost,
      port: row.smtpPort,
      secure: row.smtpSecure,
      user: row.smtpUser,
      hasPassword: Boolean(row.smtpPasswordEncrypted),
      from: row.smtpFrom,
    },
    backfillOverrides: mapBackfillOverrides(row),
    pollIntervalMinutes: row.pollIntervalMinutes,
    githubApps,
  };
};

/** Default TTL for in-memory worker settings caches (changes in Admin apply within 15s without restart). */
const DEFAULT_SETTINGS_CACHE_TTL_MS = 15_000;

export interface CachedLoaderOptions {
  ttlMs?: number;
  now?: () => number;
}

/**
 * Wraps an async settings loader with a short-TTL in-memory cache and single-flight deduplication so bursts of
 * concurrent worker jobs share one DB read + decryption. Rejected promises are never cached.
 */
export const createCachedLoader = <T>(
  load: () => Promise<T>,
  options: CachedLoaderOptions = {},
): (() => Promise<T>) & { invalidate: () => void } => {
  const ttlMs = options.ttlMs ?? DEFAULT_SETTINGS_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { value: T; expiresAt: number } | null = null;
  let inFlight: Promise<T> | null = null;
  let generation = 0;

  const fn = async (): Promise<T> => {
    if (cached && now() < cached.expiresAt) {
      return cached.value;
    }
    if (inFlight) {
      return await inFlight;
    }

    const currentGeneration = generation;
    const promise = load()
      .then((value) => {
        if (generation === currentGeneration && ttlMs > 0) {
          cached = { value, expiresAt: now() + ttlMs };
        }
        return value;
      })
      .finally(() => {
        if (inFlight === promise) {
          inFlight = null;
        }
      });
    inFlight = promise;
    return await promise;
  };

  fn.invalidate = () => {
    generation += 1;
    cached = null;
    inFlight = null;
  };

  return fn;
};
