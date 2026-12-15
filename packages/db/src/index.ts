import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "./generated/prisma/client.js";

/**
 * Global field omissions: encrypted secrets stay excluded from default queries and must be
 * requested explicitly with `select` or `omit: { ...: false }` by server-side callers.
 */
const GLOBAL_OMIT = {
  user: {
    githubAccessTokenEncrypted: true,
  },
  instanceSettings: {
    smtpPasswordEncrypted: true,
  },
  gitHubApp: {
    privateKeyEncrypted: true,
    webhookSecretEncrypted: true,
  },
} as const;

const DEFAULT_POOL_MAX = 10;
const MIN_POOL_MAX = 1;
const MAX_POOL_MAX = 100;

/**
 * Parses `DATABASE_POOL_MAX` as an integer in `[1, 100]`, falling back to `10`
 * when unset or out of range.
 */
export const parsePoolMax = (raw = process.env.DATABASE_POOL_MAX): number => {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "" || !/^\d+$/u.test(trimmed)) {
    return DEFAULT_POOL_MAX;
  }
  const parsed = Math.trunc(Number(trimmed));
  return parsed >= MIN_POOL_MAX && parsed <= MAX_POOL_MAX ? parsed : DEFAULT_POOL_MAX;
};

const resolveApplicationName = (): string => {
  const configured = process.env.DATABASE_APP_NAME?.trim();
  if (configured !== undefined && configured.length > 0) {
    return configured;
  }
  const pgAppName = process.env.PGAPPNAME?.trim();
  if (pgAppName !== undefined && pgAppName.length > 0) {
    return pgAppName;
  }
  return "repopulse";
};

const formatPgError = (err: Error): string => {
  const pgCode =
    "code" in err && typeof err.code === "string" && err.code.length > 0 ? err.code : null;
  const message = err.message.length > 0 ? err.message : err.name;
  return pgCode === null ? message : `${message} (code ${pgCode})`;
};

/**
 * Prisma 7 uses the Rust-free query compiler and connects through a driver
 * adapter (node-postgres here) instead of a native query engine.
 *
 * `statementNameGenerator` is intentionally omitted:
 * 1. With PgBouncer transaction pooling and Prisma 7 dynamic IN-list queries, named prepared
 *    statements can fail across rotated backend connections and accumulate per-connection caches.
 * 2. Unnamed statements allow PostgreSQL to generate custom plans per bind value so queries
 *    match parameterized partial indexes (e.g. `WHERE "isDraft" = false`, `WHERE "isRead" = false`).
 */
const createPrismaClient = (): PrismaClient => {
  const adapter = new PrismaPg(
    {
      connectionString: process.env.DATABASE_URL,
      max: parsePoolMax(),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      query_timeout: 35_000,
      application_name: resolveApplicationName(),
    },
    {
      onPoolError: (err) => {
        console.error(`[db] idle pool client error: ${formatPgError(err)}`);
      },
      onConnectionError: (err) => {
        console.error(`[db] connection error: ${formatPgError(err)}`);
      },
    },
  );
  // Prisma 7's `OmitOpts` generic on `PrismaClient` is invariant (`in out`), so casting back
  // to `PrismaClient` keeps `Pick<PrismaClient, "instanceSettings">` and worker signatures
  // compatible while enforcing `GLOBAL_OMIT` at runtime on every query.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Prisma 7 invariant OmitOpts generic
  return new PrismaClient({
    adapter,
    omit: GLOBAL_OMIT,
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  }) as unknown as PrismaClient;
};

declare global {
  var prisma: PrismaClient | undefined;
}

/**
 * Singleton Prisma client cached unconditionally on `globalThis` across both development
 * (Next.js HMR) and production (multiple route chunks / worker module evaluations) so a
 * single process never opens duplicate connection pools.
 */
export const prisma: PrismaClient = globalThis.prisma ?? createPrismaClient();
globalThis.prisma = prisma;

export * from "./generated/prisma/client.js";
export { encryptToken, decryptToken } from "./crypto.js";
export {
  createCachedLoader,
  GITHUB_APP_SELECT,
  GitHubAppKeyUnreadableError,
  INSTANCE_SETTINGS_ID,
  loadAdminSettingsSnapshot,
  loadDepsDefaultScanIntervalHours,
  loadDepsEnabled,
  loadGitHubAppByAppId,
  loadGitHubApps,
  loadGitHubAppWebhookSettings,
  loadBackfillOverrides,
  loadPollIntervalOverride,
  NO_BACKFILL_OVERRIDES,
  SMTP_SETTINGS_SELECT,
  SmtpPasswordUnreadableError,
  loadSmtpSettings,
  type AdminSettingsSnapshot,
  type BackfillSettingsOverrides,
  type DecryptedGitHubAppSettings,
  type DecryptedSmtpSettings,
  type GitHubAppWebhookSettings,
  type LoadedGitHubApps,
} from "./instance-settings.js";
export {
  claimNotificationDelivery,
  markNotificationDeliverySent,
  NOTIFICATION_DELIVERY_LEASE_MS,
  releaseNotificationDelivery,
  type ClaimNotificationDeliveryResult,
  type NotificationDeliveryClient,
} from "./notification-delivery.js";
