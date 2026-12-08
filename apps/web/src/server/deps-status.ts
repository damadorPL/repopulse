import { cache } from "react";

import {
  INSTANCE_SETTINGS_ID,
  loadDepsDefaultScanIntervalHours,
  loadDepsEnabled,
  prisma,
} from "@repopulse/db";
import {
  DEFAULT_DEPS_SCAN_INTERVAL_HOURS,
  DEPS_WORKER_HEARTBEAT_KEY,
  SCAN_INTERVAL_HOURS,
} from "@repopulse/deps/limits";
import type { DepsWorkerHeartbeat, ScanIntervalHours } from "@repopulse/deps/limits";

import { readDepsEnabledCached } from "@/server/deps-enabled-cache";
import { getReadyRedis, isRealtimeConfigured, withRedisTimeout } from "@/server/realtime";

/**
 * Server-only status of the Dependencies module: the admin switch, the sidebar count and
 * the `deps-worker` heartbeat. Not a `"use server"` module.
 */

/** Admin → Dependencies switch. Cached 15 s in-memory + memoized per request. */
export const isDepsEnabled = cache(
  async (): Promise<boolean> =>
    await readDepsEnabledCached(async () => await loadDepsEnabled(prisma)),
);

export const resolveDepsDefaultScanIntervalHours = (
  stored: number | null | undefined,
): ScanIntervalHours =>
  SCAN_INTERVAL_HOURS.find((hours) => hours === stored) ?? DEFAULT_DEPS_SCAN_INTERVAL_HOURS;

/** Default check interval in hours for newly added dependency projects (built-in default: 6 h). */
export const getDepsDefaultScanIntervalHours = async (): Promise<ScanIntervalHours> =>
  resolveDepsDefaultScanIntervalHours(await loadDepsDefaultScanIntervalHours(prisma));

/** The user's projects with at least one `OUTDATED` update (the sidebar badge). */
export const countOutdatedDependencyProjects = async (userId: string): Promise<number> =>
  await prisma.dependencyProject.count({
    where: { userId, updates: { some: { status: "OUTDATED" } } },
  });

export interface DepsSidebarInfo {
  /** `false` hides the "Dependencies" link. */
  enabled: boolean;
  /** Projects of the user with at least one outdated dependency; 0 while disabled. */
  outdatedProjects: number;
}

/** For the dashboard layout: one settings read, plus the count only while the module is on. */
export const getDepsSidebarInfo = cache(async (userId: string): Promise<DepsSidebarInfo> => {
  const enabled = await isDepsEnabled();
  return { enabled, outdatedProjects: enabled ? await countOutdatedDependencyProjects(userId) : 0 };
});

export type DepsWorkerStatus =
  | { state: "running"; at: Date; sandbox: DepsWorkerHeartbeat["sandbox"] }
  /** No heartbeat in Redis: `deps-worker` is not deployed, stopped or stuck (the key expires after 90 s). */
  | { state: "missing" }
  /** Redis is not configured or did not answer, so the status is unknown. */
  | { state: "unknown" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Validates the heartbeat JSON; anything malformed counts as missing. */
export const parseDepsWorkerHeartbeat = (raw: string | null): DepsWorkerStatus => {
  if (raw === null || raw === "") {
    return { state: "missing" };
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) {
      return { state: "missing" };
    }
    const at = typeof value.at === "string" ? new Date(value.at) : null;
    if (!at || Number.isNaN(at.getTime())) {
      return { state: "missing" };
    }
    const { sandbox } = value;
    const sandboxTools =
      typeof sandbox === "object" && sandbox !== null && "tools" in sandbox
        ? sandbox.tools
        : undefined;
    const tools =
      typeof sandboxTools === "object" && sandboxTools !== null
        ? Object.fromEntries(
            Object.entries(sandboxTools).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : null;
    return { state: "running", at, sandbox: tools ? { status: "ok", tools } : null };
  } catch {
    return { state: "missing" };
  }
};

/**
 * Whether lockfile regeneration is available: `deps-worker` is running (fresh heartbeat) and its last probe of the
 * sandbox succeeded. Without it, groups that need a lockfile can't get an update PR (the worker would refuse them).
 */
export const lockfileRegenerationAvailable = (status: DepsWorkerStatus): boolean =>
  status.state === "running" && status.sandbox !== null;

/** {@link lockfileRegenerationAvailable} for the current heartbeat (Redis down or no heartbeat → `false`). */
export const readLockfileRegenerationAvailable = async (): Promise<boolean> =>
  lockfileRegenerationAvailable(await readDepsWorkerStatus());

export const readDepsWorkerStatus = async (): Promise<DepsWorkerStatus> => {
  if (!isRealtimeConfigured()) {
    return { state: "unknown" };
  }
  try {
    const raw = await withRedisTimeout(
      (async () => {
        const redis = await getReadyRedis();
        return await redis.get(DEPS_WORKER_HEARTBEAT_KEY);
      })(),
    );
    return parseDepsWorkerHeartbeat(raw);
  } catch {
    return { state: "unknown" };
  }
};

export interface DepsAdminView {
  enabled: boolean;
  defaultScanIntervalHours: ScanIntervalHours;
  worker: DepsWorkerStatus;
  appConfigured: boolean;
  projects: number;
  /** Users with at least one project. */
  users: number;
  outdatedProjects: number;
  openPullRequests: number;
}

/** Admin → Dependencies: instance-wide numbers (super admin only, so no user scope). */
export const getDepsAdminView = async (): Promise<DepsAdminView> => {
  const [settings, worker, projects, users, outdatedProjects, openPullRequests] = await Promise.all(
    [
      prisma.instanceSettings.findUnique({
        where: { id: INSTANCE_SETTINGS_ID },
        select: {
          depsEnabled: true,
          depsDefaultScanIntervalHours: true,
          githubAppId: true,
          githubAppSlug: true,
          githubAppPrivateKeyEncrypted: true,
        },
      }),
      readDepsWorkerStatus(),
      prisma.dependencyProject.count(),
      prisma.user.count({ where: { dependencyProjects: { some: {} } } }),
      prisma.dependencyProject.count({ where: { updates: { some: { status: "OUTDATED" } } } }),
      prisma.dependencyPullRequest.count({ where: { state: "OPEN" } }),
    ],
  );
  const appConfigured =
    settings !== null &&
    settings.githubAppId !== null &&
    Boolean(settings.githubAppSlug) &&
    Boolean(settings.githubAppPrivateKeyEncrypted);
  return {
    enabled: settings?.depsEnabled ?? false,
    defaultScanIntervalHours: resolveDepsDefaultScanIntervalHours(
      settings?.depsDefaultScanIntervalHours,
    ),
    worker,
    appConfigured,
    projects,
    users,
    outdatedProjects,
    openPullRequests,
  };
};
