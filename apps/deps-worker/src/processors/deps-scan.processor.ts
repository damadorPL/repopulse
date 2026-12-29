import { Worker } from "bullmq";
import type { Job, Queue } from "bullmq";

import { loadDepsEnabled } from "@repopulse/db";
import type { Prisma, PrismaClient } from "@repopulse/db";
import {
  formatTarget,
  groupCapability,
  groupUpdates,
  hasBaseFileDrift,
  isRegistryUnavailableError,
  mapWithConcurrency,
  MAX_ADVISORIES_PER_PROJECT,
  MAX_DEPENDENCIES_PER_PROJECT,
  osvPackageKey,
  parseTarget,
} from "@repopulse/deps";
import type {
  AdvisorySeverity,
  OsvAuditResult,
  OsvPackageQuery,
  SemverType,
} from "@repopulse/deps";
import {
  GitHubRateLimitError,
  GitHubRepositoryNotFoundError,
  isGitHubHttpError,
} from "@repopulse/github";
import type { GitTreeSnapshot } from "@repopulse/github";
import {
  deduplicatedJobOptions,
  DEPS_JOB_NAMES,
  DEPS_QUEUE_NAMES,
  DEPS_UPDATE_PRIORITY,
  depsUpdateJobId,
  rateLimitDelayMs,
} from "@repopulse/queue";
import type { DepsNotifyJobData, DepsScanJobData, DepsUpdateQueue, Redis } from "@repopulse/queue";

import {
  analyzeProject,
  capDependencies,
  collectAuditPackages,
  createSnapshotReader,
  lookupRegistries,
  planAnalysis,
  rowKey,
} from "../analysis.js";
import type { AuditTargetPackage, PlannedDependency, RegistryLookupFn } from "../analysis.js";
import { PRIVATE_WITHOUT_APP_MESSAGE } from "../github-access.js";
import type { GitHubAccess, ReadCandidate } from "../github-access.js";
import { defaultGitHubApi } from "../github-api.js";
import type { GitHubApi, Octokit } from "../github-api.js";
import { createLogger } from "../logger.js";
import { storeNotificationIntents } from "../notification-outbox.js";
import type { BlobCache, LockfileCache, TreeCache } from "../registry-cache.js";
import {
  digestScanId,
  enqueuePullRequestNotificationIntents,
  flushOutboxBestEffort,
  passesDependencyNotificationLevel,
  publish,
  rulesFor,
} from "./notify-jobs.js";
import type { NotifyQueue } from "./notify-jobs.js";
import { ownerHasPermission, revokePullRequestMode } from "./repo-access.js";

const log = createLogger("deps-scan");

/** Consecutive failures after which a project is paused (like repository polling). */
export const MAX_ERROR_COUNT = 5;
/** A paused project is retried this long after its last failure ("Check now" works at any time). */
export const PAUSED_RESCAN_MS = 7 * 24 * 3_600_000;
/** Transient failures (registry down, network) are retried after at most this long. */
const FAILED_RESCAN_MAX_MS = 6 * 3_600_000;
/** Interactive transactions of a large project (1,000 rows) need more than Prisma's 5 s default. */
const TRANSACTION_OPTIONS = { timeout: 60_000, maxWait: 10_000 };

/** A private repository read with the App token whose owner no longer has read permission. */
export const NO_ACCESS_MESSAGE = "You no longer have access to this private repository";

const SCAN_FAILED_MESSAGE =
  "The dependency check failed. It will be retried on the next scheduled check.";

export interface DepsScanDeps {
  prisma: PrismaClient;
  redis: Pick<Redis, "publish">;
  scanQueue: Pick<Queue<DepsScanJobData>, "rateLimit">;
  updateQueue: Pick<DepsUpdateQueue, "addBulk" | "getDeduplicationJobId">;
  notifyQueue: NotifyQueue;
  access: Pick<GitHubAccess, "readAccess" | "invalidate">;
  github?: Pick<
    GitHubApi,
    | "createOctokit"
    | "fetchGitTree"
    | "readBlobs"
    | "getPullRequestState"
    | "getCollaboratorPermission"
    | "getUserLoginById"
  >;
  registry: RegistryLookupFn;
  /** Optional OSV advisory auditor; when omitted (e.g. unit tests), advisory auditing is skipped. */
  audit?: (packages: readonly OsvPackageQuery[]) => Promise<OsvAuditResult>;
  blobCache?: BlobCache | null;
  lockCache?: LockfileCache | null;
  treeCache?: TreeCache | null;
  loadDepsEnabled?: () => Promise<boolean>;
  /** `true` when the sandbox is configured (`DEPS_SANDBOX_TOKEN`): groups that need a lockfile may get PRs. */
  lockfileRegeneration: boolean;
  now?: () => Date;
}

export type DepsScanOutcome =
  | { status: "SKIPPED"; reason: "DISABLED" | "PROJECT_GONE" }
  | { status: "PRIVATE_WITHOUT_APP" }
  | { status: "NO_ACCESS"; switchedToNotify: boolean }
  | { status: "NOT_FOUND"; errorCount: number }
  | {
      status: "SCANNED";
      manifests: number;
      dependencies: number;
      outdated: number;
      majors: number;
      advisories?: number;
      digests: number;
      autoUpdates: number;
      pullRequests: { merged: number; closed: number; edited: number };
    };

type ProjectRow = NonNullable<Awaited<ReturnType<PrismaClient["dependencyProject"]["findUnique"]>>>;

const notFoundMessage = (fullName: string): string =>
  `${fullName} was not found on GitHub. It may have been renamed, deleted or made private (install the GitHub App to check private repositories).`;

const registryMessage = (error: {
  registry: "npm" | "pypi" | "docker" | "github-actions";
}): string => {
  switch (error.registry) {
    case "npm":
      return "The npm registry is not responding. The check will be retried.";
    case "pypi":
      return "PyPI is not responding. The check will be retried.";
    case "docker":
      return "The Docker registry is not responding. The check will be retried.";
    case "github-actions":
      return "GitHub is not responding. The check will be retried.";
  }
};

/** Reads the tree with each candidate in turn, moving on only when GitHub rejects a token (401). */
const fetchWithFallback = async (
  deps: DepsScanDeps,
  github: NonNullable<DepsScanDeps["github"]>,
  project: ProjectRow,
  candidates: ReadCandidate[],
  installationId: number | null,
  knownCommitSha: string | null,
  signal: AbortSignal | undefined,
): Promise<{ snapshot: GitTreeSnapshot; candidate: ReadCandidate; octokit: Octokit }> => {
  for (const [index, candidate] of candidates.entries()) {
    const octokit = github.createOctokit({ accessToken: candidate.token });
    try {
      const snapshot = await github.fetchGitTree({
        owner: project.owner,
        name: project.name,
        repositoryId: Number(project.githubRepoId),
        ...(knownCommitSha !== null && knownCommitSha.length > 0 ? { knownCommitSha } : {}),
        octokit,
        ...(signal ? { signal } : {}),
      });
      return { snapshot, candidate, octokit };
    } catch (error) {
      if (isGitHubHttpError(error) && error.status === 401) {
        if (candidate.source === "app" && installationId !== null) {
          deps.access.invalidate(installationId);
        }
        if (index < candidates.length - 1) {
          log.warn(
            { queue: DEPS_QUEUE_NAMES.scan, projectId: project.id, source: candidate.source },
            `${project.fullName}: ${candidate.source} token was rejected (401); trying the next one`,
          );
          continue;
        }
      }
      throw error;
    }
  }
  throw new Error("no read credentials");
};

interface RowData {
  ecosystem: "NPM" | "PYPI" | "DOCKER" | "GITHUB_ACTIONS" | null;
  declared: string;
  currentVersion: string | null;
  wantedVersion: string | null;
  targetVersion: string | null;
  latestVersion: string | null;
  level: SemverType | null;
  status: Exclude<PlannedDependency["selection"]["status"], "UP_TO_DATE">;
  targetReleasedAt: Date | null;
  sourceRepoUrl: string | null;
}

const rowData = (planned: PlannedDependency): RowData | null => {
  const { selection, dependency } = planned;
  if (selection.status === "UP_TO_DATE") {
    return null;
  }
  return {
    ecosystem: planned.ecosystem,
    declared: dependency.declared,
    currentVersion: planned.currentVersion,
    wantedVersion: selection.wantedVersion,
    targetVersion: selection.targetVersion,
    latestVersion: selection.latestVersion,
    level: selection.level,
    status: selection.status,
    targetReleasedAt: selection.targetReleasedAt,
    sourceRepoUrl: selection.status === "UNSUPPORTED_SOURCE" ? null : planned.sourceRepoUrl,
  };
};

const sameDate = (a: Date | null, b: Date | null): boolean =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

const sameStringArray = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

interface ManifestData {
  ecosystem: "NPM" | "PYPI" | "DOCKER" | "GITHUB_ACTIONS";
  packageManager: "NPM" | "PNPM" | "BUN" | "YARN" | "PIP" | "PIP_TOOLS" | "UV" | "POETRY" | "NONE";
  lockfilePath: string | null;
  workspaceRoot: string | null;
  blobSha: string;
  dependencyCount: number;
  warnings: string[];
}

const manifestChanged = (existing: ManifestData, next: ManifestData): boolean =>
  existing.ecosystem !== next.ecosystem ||
  existing.packageManager !== next.packageManager ||
  existing.lockfilePath !== next.lockfilePath ||
  existing.workspaceRoot !== next.workspaceRoot ||
  existing.blobSha !== next.blobSha ||
  existing.dependencyCount !== next.dependencyCount ||
  !sameStringArray(existing.warnings, next.warnings);

const UPDATE_BATCH_SIZE = 50;
const CREATE_BATCH_SIZE = 500;

const rowChanged = (
  existing: RowData & { firstSeenAt: Date; notifiedAt: Date | null },
  next: RowData,
): boolean =>
  existing.ecosystem !== next.ecosystem ||
  existing.declared !== next.declared ||
  existing.currentVersion !== next.currentVersion ||
  existing.wantedVersion !== next.wantedVersion ||
  existing.targetVersion !== next.targetVersion ||
  existing.latestVersion !== next.latestVersion ||
  existing.level !== next.level ||
  existing.status !== next.status ||
  !sameDate(existing.targetReleasedAt, next.targetReleasedAt) ||
  existing.sourceRepoUrl !== next.sourceRepoUrl;

type StoredManifestRow = {
  id: string;
  path: string;
} & ManifestData;

type StoredUpdateRow = Awaited<ReturnType<PrismaClient["dependencyUpdate"]["findMany"]>>[number];
type TxClient = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

interface PendingUpdateRow {
  id: string;
  data: RowData;
  firstSeenAt: Date;
  notifiedAt: Date | null;
}

const syncManifests = async (
  tx: TxClient,
  projectId: string,
  analysis: ReturnType<typeof capDependencies>,
  storedManifests: readonly StoredManifestRow[],
): Promise<Map<string, string>> => {
  const detectedPaths = analysis.manifests.map((m) => m.detected.path);
  const detectedPathSet = new Set(detectedPaths);
  if (storedManifests.some((m) => !detectedPathSet.has(m.path))) {
    await tx.dependencyManifest.deleteMany({
      where: { projectId, path: { notIn: detectedPaths } },
    });
  }
  const storedByPath = new Map(storedManifests.map((m) => [m.path, m]));
  const idsByPath = new Map<string, string>();
  const manifestsToCreate: (ManifestData & { projectId: string; path: string })[] = [];
  const manifestsToUpdate: { id: string; data: ManifestData }[] = [];

  for (const [index, manifest] of analysis.manifests.entries()) {
    const { detected } = manifest;
    // Project-level warnings (manifest / dependency caps) are shown with the first manifest.
    const warnings =
      index === 0 ? [...new Set([...analysis.warnings, ...manifest.warnings])] : manifest.warnings;
    const data: ManifestData = {
      ecosystem: detected.ecosystem,
      packageManager: detected.packageManager,
      lockfilePath: detected.lockfilePath,
      workspaceRoot: detected.workspaceRoot,
      blobSha: detected.blobSha ?? "",
      dependencyCount: manifest.dependencies.length,
      warnings,
    };
    const existing = storedByPath.get(detected.path);
    if (existing) {
      idsByPath.set(detected.path, existing.id);
      if (manifestChanged(existing, data)) {
        manifestsToUpdate.push({ id: existing.id, data });
      }
    } else {
      manifestsToCreate.push({ projectId, path: detected.path, ...data });
    }
  }
  if (manifestsToCreate.length > 0) {
    const created = await tx.dependencyManifest.createManyAndReturn({
      data: manifestsToCreate,
      skipDuplicates: true,
      select: { id: true, path: true },
    });
    for (const row of created) {
      idsByPath.set(row.path, row.id);
    }
    if (created.length < manifestsToCreate.length) {
      const missingPaths = manifestsToCreate
        .map((manifest) => manifest.path)
        .filter((manifestPath) => !idsByPath.has(manifestPath));
      if (missingPaths.length > 0) {
        const existingCreated = await tx.dependencyManifest.findMany({
          where: { projectId, path: { in: missingPaths } },
          select: { id: true, path: true },
        });
        for (const row of existingCreated) {
          idsByPath.set(row.path, row.id);
        }
      }
    }
  }
  if (manifestsToUpdate.length > 0) {
    await Promise.all(
      manifestsToUpdate.map(
        async (entry) =>
          await tx.dependencyManifest.update({
            where: { id: entry.id },
            data: entry.data,
            select: { id: true },
          }),
      ),
    );
  }
  return idsByPath;
};

const flushUpdateRows = async (tx: TxClient, toUpdate: PendingUpdateRow[]): Promise<void> => {
  if (toUpdate.length === 0) {
    return;
  }
  toUpdate.sort((a, b) => {
    if (a.id < b.id) {
      return -1;
    }
    return a.id > b.id ? 1 : 0;
  });
  if (toUpdate.length > 1 && typeof (tx as { $executeRaw?: unknown }).$executeRaw === "function") {
    const payload = toUpdate.map((entry) => ({
      id: entry.id,
      declared: entry.data.declared,
      currentVersion: entry.data.currentVersion,
      wantedVersion: entry.data.wantedVersion,
      targetVersion: entry.data.targetVersion,
      latestVersion: entry.data.latestVersion,
      level: entry.data.level,
      status: entry.data.status,
      targetReleasedAt: entry.data.targetReleasedAt
        ? entry.data.targetReleasedAt.toISOString()
        : null,
      sourceRepoUrl: entry.data.sourceRepoUrl,
      firstSeenAt: entry.firstSeenAt.toISOString(),
      notifiedAt: entry.notifiedAt ? entry.notifiedAt.toISOString() : null,
    }));
    await tx.$executeRaw`
      UPDATE "DependencyUpdate" AS u
      SET
        "declared" = v."declared",
        "currentVersion" = v."currentVersion",
        "wantedVersion" = v."wantedVersion",
        "targetVersion" = v."targetVersion",
        "latestVersion" = v."latestVersion",
        "level" = v."level"::"SemverType",
        "status" = v."status"::"DependencyUpdateStatus",
        "targetReleasedAt" = v."targetReleasedAt",
        "sourceRepoUrl" = v."sourceRepoUrl",
        "firstSeenAt" = v."firstSeenAt",
        "notifiedAt" = v."notifiedAt"
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS v(
        "id" text,
        "declared" text,
        "currentVersion" text,
        "wantedVersion" text,
        "targetVersion" text,
        "latestVersion" text,
        "level" text,
        "status" text,
        "targetReleasedAt" timestamptz,
        "sourceRepoUrl" text,
        "firstSeenAt" timestamptz,
        "notifiedAt" timestamptz
      )
      WHERE u."id" = v."id"
    `;
    return;
  }
  for (let i = 0; i < toUpdate.length; i += UPDATE_BATCH_SIZE) {
    const batch = toUpdate.slice(i, i + UPDATE_BATCH_SIZE);
    await Promise.all(
      batch.map(
        async (entry) =>
          await tx.dependencyUpdate.update({
            where: { id: entry.id },
            data: { ...entry.data, firstSeenAt: entry.firstSeenAt, notifiedAt: entry.notifiedAt },
            select: { id: true },
          }),
      ),
    );
  }
};

const syncDependencyUpdates = async (
  tx: TxClient,
  params: {
    projectId: string;
    planned: readonly PlannedDependency[];
    existingByKey: ReadonlyMap<string, StoredUpdateRow>;
    idsByPath: ReadonlyMap<string, string>;
    scannedAt: Date;
    markInitialNotifiedAt: Date | null;
  },
): Promise<void> => {
  const keep = new Set<string>();
  const toCreate: Prisma.DependencyUpdateCreateManyInput[] = [];
  const toUpdate: PendingUpdateRow[] = [];
  for (const item of params.planned) {
    const data = rowData(item);
    if (!data) {
      continue;
    }
    const { path } = item.manifest.detected;
    const key = rowKey(path, item.dependency.name, item.dependency.kind, item.dependency.group);
    if (keep.has(key)) {
      continue;
    }
    keep.add(key);
    const existing = params.existingByKey.get(key);
    if (!existing) {
      const manifestId = params.idsByPath.get(path);
      if (manifestId === undefined) {
        throw new Error(`Missing manifest id for ${path}`);
      }
      toCreate.push({
        projectId: params.projectId,
        manifestId,
        name: item.dependency.name,
        kind: item.dependency.kind,
        group: item.dependency.group,
        ...data,
        firstSeenAt: params.scannedAt,
        notifiedAt:
          data.status === "OUTDATED" && params.markInitialNotifiedAt !== null
            ? params.markInitialNotifiedAt
            : null,
      });
      continue;
    }
    const sameTarget = existing.targetVersion === data.targetVersion;
    const nextNotifiedAt =
      data.status === "OUTDATED" && params.markInitialNotifiedAt !== null
        ? sameTarget
          ? (existing.notifiedAt ?? params.markInitialNotifiedAt)
          : params.markInitialNotifiedAt
        : sameTarget
          ? existing.notifiedAt
          : null;
    if (!sameTarget || rowChanged(existing, data) || nextNotifiedAt !== existing.notifiedAt) {
      toUpdate.push({
        id: existing.id,
        data,
        // Same target: keep firstSeenAt / notifiedAt. A new target is new news.
        firstSeenAt: sameTarget ? existing.firstSeenAt : params.scannedAt,
        notifiedAt: nextNotifiedAt,
      });
    }
  }
  await flushUpdateRows(tx, toUpdate);
  const stale = [...params.existingByKey]
    .filter(([key]) => !keep.has(key))
    .map(([, row]) => row.id);
  if (stale.length > 0) {
    await tx.dependencyUpdate.deleteMany({ where: { id: { in: stale } } });
  }
  for (let i = 0; i < toCreate.length; i += CREATE_BATCH_SIZE) {
    await tx.dependencyUpdate.createMany({
      data: toCreate.slice(i, i + CREATE_BATCH_SIZE),
      skipDuplicates: true,
    });
  }
};

const SEVERITY_RANK: Record<AdvisorySeverity, number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
  UNKNOWN: 4,
};

const advisoryKey = (
  manifestId: string,
  ecosystem: string,
  packageName: string,
  installedVersion: string,
  advisoryId: string,
): string => `${manifestId}\0${ecosystem}\0${packageName}\0${installedVersion}\0${advisoryId}`;

const syncDependencyAdvisories = async (
  tx: TxClient,
  params: {
    projectId: string;
    idsByPath: Map<string, string>;
    auditPackages: readonly AuditTargetPackage[];
    auditResult: OsvAuditResult;
    markInitialNotifiedAt: Date | null;
  },
): Promise<number> => {
  const { projectId, idsByPath, auditPackages, auditResult, markInitialNotifiedAt } = params;
  const desired = new Map<
    string,
    {
      manifestId: string;
      ecosystem: AuditTargetPackage["ecosystem"];
      packageName: string;
      installedVersion: string;
      isDirect: boolean;
      advisoryId: string;
      aliases: string[];
      severity: AdvisorySeverity;
      cvssScore: number | null;
      summary: string;
      advisoryUrl: string | null;
      fixedVersion: string | null;
    }
  >();

  for (const pkg of auditPackages) {
    const manifestId = idsByPath.get(pkg.manifestPath);
    if (manifestId === undefined) {
      continue;
    }
    const found = auditResult.byPackage.get(osvPackageKey(pkg.ecosystem, pkg.name, pkg.version));
    if (!found || found.length === 0) {
      continue;
    }
    for (const adv of found) {
      const key = advisoryKey(manifestId, pkg.ecosystem, pkg.name, pkg.version, adv.advisoryId);
      const existing = desired.get(key);
      if (existing) {
        existing.isDirect = existing.isDirect || pkg.isDirect;
        continue;
      }
      desired.set(key, {
        manifestId,
        ecosystem: pkg.ecosystem,
        packageName: pkg.name,
        installedVersion: pkg.version,
        isDirect: pkg.isDirect,
        advisoryId: adv.advisoryId,
        aliases: adv.aliases,
        severity: adv.severity,
        cvssScore: adv.cvssScore,
        summary: adv.summary,
        advisoryUrl: adv.advisoryUrl,
        fixedVersion: adv.fixedVersion,
      });
    }
  }

  const capped = [...desired.entries()]
    .sort(([, a], [, b]) => {
      const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
      if (sevDiff !== 0) {
        return sevDiff;
      }
      if (a.isDirect !== b.isDirect) {
        return a.isDirect ? -1 : 1;
      }
      return a.packageName.localeCompare(b.packageName);
    })
    .slice(0, MAX_ADVISORIES_PER_PROJECT);

  const existingRows = await tx.dependencyAdvisory.findMany({
    where: { projectId },
    select: {
      id: true,
      manifestId: true,
      ecosystem: true,
      packageName: true,
      installedVersion: true,
      advisoryId: true,
    },
  });
  const existingByKey = new Map(
    existingRows.map((row) => [
      advisoryKey(
        row.manifestId,
        row.ecosystem,
        row.packageName,
        row.installedVersion,
        row.advisoryId,
      ),
      row.id,
    ]),
  );

  const keepIds = new Set<string>();
  const toCreate: Prisma.DependencyAdvisoryCreateManyInput[] = [];
  const toUpdate: {
    id: string;
    isDirect: boolean;
    aliases: string[];
    severity: AdvisorySeverity;
    cvssScore: number | null;
    summary: string;
    advisoryUrl: string | null;
    fixedVersion: string | null;
  }[] = [];

  for (const [key, entry] of capped) {
    const existingId = existingByKey.get(key);
    if (existingId === undefined) {
      toCreate.push({
        projectId,
        ...entry,
        ...(markInitialNotifiedAt !== null ? { notifiedAt: markInitialNotifiedAt } : {}),
      });
    } else {
      keepIds.add(existingId);
      toUpdate.push({
        id: existingId,
        isDirect: entry.isDirect,
        aliases: entry.aliases,
        severity: entry.severity,
        cvssScore: entry.cvssScore,
        summary: entry.summary,
        advisoryUrl: entry.advisoryUrl,
        fixedVersion: entry.fixedVersion,
      });
    }
  }

  const staleIds = existingRows.filter((row) => !keepIds.has(row.id)).map((row) => row.id);
  if (staleIds.length > 0) {
    await tx.dependencyAdvisory.deleteMany({ where: { id: { in: staleIds } } });
  }
  for (let i = 0; i < toUpdate.length; i += UPDATE_BATCH_SIZE) {
    const batch = toUpdate.slice(i, i + UPDATE_BATCH_SIZE);
    await Promise.all(
      batch.map((row) =>
        tx.dependencyAdvisory.update({
          where: { id: row.id },
          data: {
            isDirect: row.isDirect,
            aliases: row.aliases,
            severity: row.severity,
            cvssScore: row.cvssScore,
            summary: row.summary,
            advisoryUrl: row.advisoryUrl,
            fixedVersion: row.fixedVersion,
          },
        }),
      ),
    );
  }
  for (let i = 0; i < toCreate.length; i += CREATE_BATCH_SIZE) {
    await tx.dependencyAdvisory.createMany({
      data: toCreate.slice(i, i + CREATE_BATCH_SIZE),
      skipDuplicates: true,
    });
  }
  return capped.length;
};

/** Atomic failure persistence: computes `nextScanAt` + `errorCount` (and optional `isPrivate`) in one query. */
const persistScanFailure = async (params: {
  prisma: PrismaClient;
  redis: Pick<Redis, "publish">;
  project: ProjectRow;
  requester: string | undefined;
  at: Date;
  message: string;
  countIt: boolean;
  normalRescanMs: number;
  markPrivate?: boolean;
}): Promise<number> => {
  const { prisma, project, requester, at } = params;
  const normalNextScanAt = new Date(at.getTime() + params.normalRescanMs);
  const pausedNextScanAt = new Date(at.getTime() + PAUSED_RESCAN_MS);
  let errorCount: number;
  if (typeof (prisma as { $queryRaw?: unknown }).$queryRaw === "function") {
    const increment = params.countIt ? 1 : 0;
    const markPrivate = Boolean(params.markPrivate);
    const rows = await prisma.$queryRaw<{ errorCount: number }[]>`
      UPDATE "DependencyProject"
      SET
        "scanStatus" = 'ERROR'::"DepsScanStatus",
        "scanError" = ${params.message},
        "errorCount" = "errorCount" + ${increment},
        "nextScanAt" = CASE
          WHEN ${params.countIt} AND "errorCount" + ${increment} >= ${MAX_ERROR_COUNT} THEN ${pausedNextScanAt}::timestamptz
          ELSE ${normalNextScanAt}::timestamptz
        END,
        "isPrivate" = CASE WHEN ${markPrivate} THEN true ELSE "isPrivate" END,
        "updatedAt" = ${at}::timestamptz
      WHERE "id" = ${project.id}
      RETURNING "errorCount"
    `;
    errorCount = rows[0]?.errorCount ?? project.errorCount + increment;
  } else {
    const paused = params.countIt && project.errorCount + 1 >= MAX_ERROR_COUNT;
    const updated = await prisma.dependencyProject.update({
      where: { id: project.id },
      data: {
        scanStatus: "ERROR",
        scanError: params.message,
        nextScanAt: paused ? pausedNextScanAt : normalNextScanAt,
        ...(params.countIt ? { errorCount: { increment: 1 } } : {}),
        ...(params.markPrivate === true ? { isPrivate: true } : {}),
      },
      select: { errorCount: true },
    });
    ({ errorCount } = updated);
  }
  if (requester !== undefined && requester.length > 0) {
    await publish(params.redis, requester, {
      type: "DEPS_SCAN_FAILED",
      projectId: project.id,
      fullName: project.fullName,
      message: params.message,
    });
  }
  return errorCount;
};

const fetchSnapshotWithCache = async (params: {
  deps: DepsScanDeps;
  github: NonNullable<DepsScanDeps["github"]>;
  project: ProjectRow;
  candidates: ReadCandidate[];
  installationId: number | null;
  signal: AbortSignal | undefined;
}): Promise<{ snapshot: GitTreeSnapshot; candidate: ReadCandidate; octokit: Octokit }> => {
  const { deps, github, project } = params;
  const cachedTree =
    project.lastScannedSha !== null && project.lastScannedSha.length > 0 && deps.treeCache
      ? await deps.treeCache.get(project.githubRepoId, project.lastScannedSha)
      : null;
  const fetched = await fetchWithFallback(
    deps,
    github,
    project,
    params.candidates,
    params.installationId,
    cachedTree ? project.lastScannedSha : null,
    params.signal,
  );
  const { candidate, octokit } = fetched;
  let { snapshot } = fetched;
  if (BigInt(snapshot.repository.id) !== project.githubRepoId) {
    throw new GitHubRepositoryNotFoundError(project.owner, project.name);
  }
  if (snapshot.unchanged === true && cachedTree) {
    snapshot = { ...snapshot, entries: cachedTree.entries, truncated: cachedTree.truncated };
  } else if (
    typeof snapshot.commitSha === "string" &&
    snapshot.commitSha.length > 0 &&
    deps.treeCache
  ) {
    await deps.treeCache.set(BigInt(snapshot.repository.id), snapshot.commitSha, {
      entries: snapshot.entries,
      truncated: snapshot.truncated,
    });
  }
  return { snapshot, candidate, octokit };
};

const handleScanCatch = async (params: {
  error: unknown;
  job: Job<DepsScanJobData>;
  deps: DepsScanDeps;
  project: ProjectRow;
  requester: string | undefined;
  intervalMs: number;
  now: () => Date;
  ctx: { queue: string; jobId: string | undefined; projectId: string };
}): Promise<DepsScanOutcome> => {
  const { error, job, deps, project, requester, intervalMs, now, ctx } = params;
  if (error instanceof GitHubRateLimitError) {
    const delayMs = rateLimitDelayMs(error.resetAt, now());
    await deps.prisma.dependencyProject.update({
      where: { id: project.id },
      data: { scanStatus: "QUEUED" },
      select: { id: true },
    });
    await deps.scanQueue.rateLimit(delayMs);
    log.warn(
      { ...ctx, delayMs },
      `${project.fullName}: GitHub rate limit exceeded; pausing deps-scan for ${Math.ceil(delayMs / 1000)}s`,
    );
    // oxlint-disable-next-line unicorn/throw-new-error -- BullMQ Worker.RateLimitError() is a static factory, not a constructor.
    throw Worker.RateLimitError();
  }
  if (error instanceof GitHubRepositoryNotFoundError) {
    const errorCount = await persistScanFailure({
      prisma: deps.prisma,
      redis: deps.redis,
      project,
      requester,
      at: now(),
      message: notFoundMessage(project.fullName),
      countIt: true,
      normalRescanMs: intervalMs,
    });
    log.warn(
      { ...ctx, errorCount },
      `${project.fullName}: not found (errorCount ${errorCount}/${MAX_ERROR_COUNT})`,
    );
    return { status: "NOT_FOUND", errorCount };
  }

  // Registry 429 / 5xx, network, anything else: BullMQ retries; the previous results stay. Only the last attempt counts.
  const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  const message = isRegistryUnavailableError(error) ? registryMessage(error) : SCAN_FAILED_MESSAGE;
  try {
    await (finalAttempt
      ? persistScanFailure({
          prisma: deps.prisma,
          redis: deps.redis,
          project,
          requester,
          at: now(),
          message,
          countIt: true,
          normalRescanMs: Math.min(intervalMs, FAILED_RESCAN_MAX_MS),
        })
      : deps.prisma.dependencyProject.update({
          where: { id: project.id },
          data: { scanStatus: "QUEUED" },
          select: { id: true },
        }));
  } catch (recordError) {
    log.error({ ...ctx, err: recordError }, `${project.fullName}: could not record the failure`);
  }
  log.warn(
    { ...ctx, attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1, err: error },
    `${project.fullName}: attempt ${job.attemptsMade + 1}/${job.opts.attempts ?? 1} failed: ${Error.isError(error) ? error.message : String(error)}`,
  );
  throw error;
};

const planAndPersistScan = async (params: {
  deps: DepsScanDeps;
  project: ProjectRow;
  repo: GitTreeSnapshot["repository"];
  commitSha: string | null;
  matchedAppId: number | null;
  analysis: ReturnType<typeof capDependencies>;
  auditPackages?: readonly AuditTargetPackage[];
  auditResult?: OsvAuditResult;
  intervalMs: number;
  markInitialNotified: boolean;
  now: () => Date;
  signal: AbortSignal | undefined;
}): Promise<{ manifestIds: Map<string, string>; scannedAt: Date; advisoriesCount: number }> => {
  const {
    deps,
    project,
    repo,
    commitSha,
    matchedAppId,
    analysis,
    auditPackages,
    auditResult,
    intervalMs,
    markInitialNotified,
    now,
    signal,
  } = params;
  const { prisma } = deps;
  const projectId = project.id;
  const lookups = await lookupRegistries(
    analysis.manifests.flatMap((m) =>
      m.dependencies
        .filter((d) => d.dependency.supported)
        .map((d) => ({ ecosystem: d.ecosystem, name: d.dependency.name })),
    ),
    deps.registry,
    signal,
  );
  const scannedAt = now();
  const markInitialNotifiedAt = markInitialNotified ? scannedAt : null;

  const manifestIds = await prisma.$transaction(async (tx) => {
    const [freshProject, storedManifests, storedUpdates] = await Promise.all([
      tx.dependencyProject.findUnique({ where: { id: projectId } }),
      tx.dependencyManifest.findMany({
        where: { projectId },
        select: {
          id: true,
          path: true,
          ecosystem: true,
          packageManager: true,
          lockfilePath: true,
          workspaceRoot: true,
          blobSha: true,
          dependencyCount: true,
          warnings: true,
        },
      }),
      tx.dependencyUpdate.findMany({ where: { projectId } }),
    ]);
    const manifestPathById = new Map(storedManifests.map((m) => [m.id, m.path]));
    const dismissed = new Map<string, string>();
    const existingByKey = new Map<string, StoredUpdateRow>();
    for (const row of storedUpdates) {
      const path = manifestPathById.get(row.manifestId);
      if (path === undefined || path.length === 0) {
        continue;
      }
      const key = rowKey(path, row.name, row.kind, row.group);
      existingByKey.set(key, row);
      if (
        row.status === "DISMISSED" &&
        row.targetVersion !== null &&
        row.targetVersion.length > 0
      ) {
        dismissed.set(key, row.targetVersion);
      }
    }
    const planned = planAnalysis(
      analysis.manifests,
      lookups,
      freshProject ?? project,
      dismissed,
      scannedAt,
    );
    const idsByPath = await syncManifests(tx, projectId, analysis, storedManifests);
    await syncDependencyUpdates(tx, {
      projectId,
      planned,
      existingByKey,
      idsByPath,
      scannedAt,
      markInitialNotifiedAt,
    });
    const advisoriesCount =
      auditPackages && auditResult
        ? await syncDependencyAdvisories(tx, {
            projectId,
            idsByPath,
            auditPackages,
            auditResult,
            markInitialNotifiedAt,
          })
        : 0;
    await tx.dependencyProject.update({
      where: { id: projectId },
      data: {
        owner: repo.owner,
        name: repo.name,
        fullName: repo.fullName,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate,
        ...(matchedAppId !== null ? { githubAppId: matchedAppId } : {}),
        lastScannedAt: scannedAt,
        lastScannedSha: commitSha,
        nextScanAt: new Date(scannedAt.getTime() + intervalMs),
        scanStatus: "IDLE",
        scanError: null,
        errorCount: 0,
      },
      select: { id: true },
    });
    return { idsByPath, advisoriesCount };
  }, TRANSACTION_OPTIONS);
  return {
    manifestIds: manifestIds.idsByPath,
    scannedAt,
    advisoriesCount: manifestIds.advisoriesCount,
  };
};

/**
 * `deps-scan` job: read the default-branch tree with the best read credentials, detect and parse
 * the manifests, look up the registries, plan, persist in one transaction, refresh the open PRs, then SSE, digest
 * notifications and (AUTO_PR) update jobs.
 */
export const processDepsScan = async (
  job: Job<DepsScanJobData>,
  deps: DepsScanDeps,
  signal?: AbortSignal,
): Promise<DepsScanOutcome> => {
  const { prisma } = deps;
  const github = deps.github ?? defaultGitHubApi;
  const now = () => deps.now?.() ?? new Date();
  const { projectId, trigger } = job.data;
  const ctx = { queue: DEPS_QUEUE_NAMES.scan, jobId: job.id, projectId };

  const enabled = deps.loadDepsEnabled
    ? await deps.loadDepsEnabled()
    : await loadDepsEnabled(prisma);
  if (!enabled) {
    log.info(ctx, `project ${projectId}: dependency checks are disabled; scan skipped`);
    return { status: "SKIPPED", reason: "DISABLED" };
  }
  const project = await prisma.dependencyProject.findUnique({ where: { id: projectId } });
  if (!project) {
    return { status: "SKIPPED", reason: "PROJECT_GONE" };
  }
  const user = await prisma.user.findUnique({
    where: { id: project.userId },
    select: { id: true, githubId: true, githubLogin: true, githubAccessTokenEncrypted: true },
  });
  if (!user) {
    return { status: "SKIPPED", reason: "PROJECT_GONE" };
  }

  const requester =
    job.data.requestedByUserId ?? (trigger === "manual" ? project.userId : undefined);
  const intervalMs = project.scanIntervalHours * 3_600_000;
  const recordHandled = async (
    message: string,
    countIt: boolean,
    markPrivate = false,
  ): Promise<number> =>
    await persistScanFailure({
      prisma,
      redis: deps.redis,
      project,
      requester,
      at: now(),
      message,
      countIt,
      normalRescanMs: intervalMs,
      markPrivate,
    });

  await prisma.dependencyProject.update({
    where: { id: projectId },
    data: { scanStatus: "SCANNING" },
    select: { id: true },
  });
  const firstScan = project.lastScannedAt === null;

  try {
    // Step 1: read credentials.
    const access = await deps.access.readAccess(project, user);
    if (access.kind === "private-without-app") {
      log.warn(ctx, `${project.fullName}: private repository without the GitHub App`);
      await recordHandled(access.message, false);
      return { status: "PRIVATE_WITHOUT_APP" };
    }

    // Step 2: tree + metadata (reuse cached Git tree when HEAD has not moved).
    const { snapshot, candidate, octokit } = await fetchSnapshotWithCache({
      deps,
      github,
      project,
      candidates: access.candidates,
      installationId: access.installationId,
      signal,
    });
    if (snapshot.repository.isPrivate && candidate.source !== "app") {
      await recordHandled(PRIVATE_WITHOUT_APP_MESSAGE, false, true);
      return { status: "PRIVATE_WITHOUT_APP" };
    }
    // Private repository read with the App token: the installation alone never grants access, so the owner's
    // read permission is checked on every scan. Without it nothing new is written and PR modes are revoked.
    if (
      snapshot.repository.isPrivate &&
      !(await ownerHasPermission(prisma, github, octokit, snapshot.repository, user, "read"))
    ) {
      const switchedToNotify = await revokePullRequestMode(deps, project, null, now());
      log.warn(
        ctx,
        `${project.fullName}: the owner has no read access to the private repository${switchedToNotify ? "; switched to notify-only" : ""}`,
      );
      await recordHandled(NO_ACCESS_MESSAGE, false);
      return { status: "NO_ACCESS", switchedToNotify };
    }
    const repo = snapshot.repository;
    const reader = createSnapshotReader(
      snapshot.entries,
      async (refs, maxBytes) =>
        await github.readBlobs(octokit, repo.owner, repo.name, refs, {
          maxBytes,
          ...(signal ? { signal } : {}),
        }),
      deps.blobCache,
    );
    const analysis = capDependencies(
      await analyzeProject({
        entries: snapshot.entries,
        manifestPaths: project.manifestPaths,
        reader,
        lockCache: deps.lockCache ?? null,
        truncated: snapshot.truncated,
      }),
      MAX_DEPENDENCIES_PER_PROJECT,
    );

    let auditPackages: AuditTargetPackage[] | undefined;
    let auditResult: OsvAuditResult | undefined;
    if (deps.audit) {
      auditPackages = await collectAuditPackages(analysis, reader);
      auditResult = await deps.audit(
        auditPackages.map((pkg) => ({
          ecosystem: pkg.ecosystem,
          name: pkg.name,
          version: pkg.version,
        })),
      );
      if (auditResult.warnings.length > 0) {
        log.warn(
          { ...ctx, warnings: auditResult.warnings },
          `${repo.fullName}: advisory audit warnings`,
        );
      }
    }

    // Step 3–4: registries, policy, and persistence in one transaction.
    const matchedAppId =
      access.installationId !== null && access.app !== null ? access.app.auth.appId : null;
    const { manifestIds, scannedAt, advisoriesCount } = await planAndPersistScan({
      deps,
      project,
      repo,
      commitSha: snapshot.commitSha,
      matchedAppId,
      analysis,
      ...(auditPackages ? { auditPackages } : {}),
      ...(auditResult ? { auditResult } : {}),
      intervalMs,
      markInitialNotified: firstScan && !project.notifyOnFirstScan,
      now,
      signal,
    });
    const current = {
      ...project,
      owner: repo.owner,
      name: repo.name,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
    };

    // Step 5: refresh open pull requests.
    const { counts: prCounts, conflictedGroupKeys } = await refreshPullRequests(
      deps,
      github,
      octokit,
      current,
      manifestIds,
    );

    // Step 6: SSE, digest, auto PRs.
    const outdatedRows = await prisma.dependencyUpdate.findMany({
      where: { projectId, status: "OUTDATED" },
      select: {
        id: true,
        manifestId: true,
        ecosystem: true,
        name: true,
        targetVersion: true,
        level: true,
        notifiedAt: true,
      },
    });
    const majors = outdatedRows.filter((row) => row.level === "MAJOR").length;
    await publish(deps.redis, project.userId, {
      type: "DEPS_SCAN_COMPLETED",
      projectId,
      fullName: repo.fullName,
      outdated: outdatedRows.length,
      majors,
    });
    const digests = await queueDigest(deps, current, outdatedRows, firstScan, scannedAt);
    const autoUpdates =
      project.updateMode === "AUTO_PR" && access.installationId !== null
        ? await queueAutoUpdates(
            deps,
            current,
            outdatedRows,
            analysis.manifests,
            manifestIds,
            {
              commitSha: snapshot.commitSha,
              entries: snapshot.entries,
              truncated: snapshot.truncated,
            },
            conflictedGroupKeys,
            prCounts.merged,
          )
        : 0;

    const dependencies = analysis.manifests.reduce((sum, m) => sum + m.dependencies.length, 0);
    log.info(
      {
        ...ctx,
        manifests: analysis.manifests.length,
        dependencies,
        outdated: outdatedRows.length,
        majors,
        advisories: advisoriesCount,
        digests,
        autoUpdates,
      },
      `${repo.fullName}: ${analysis.manifests.length} manifests, ${dependencies} dependencies, ${outdatedRows.length} outdated ` +
        `(${majors} major), ${advisoriesCount} advisories, ${reader.downloaded} blobs downloaded via ${candidate.source}, ${digests} digest job(s), ${autoUpdates} update job(s)`,
    );
    return {
      status: "SCANNED",
      manifests: analysis.manifests.length,
      dependencies,
      outdated: outdatedRows.length,
      majors,
      advisories: advisoriesCount,
      digests,
      autoUpdates,
      pullRequests: prCounts,
    };
  } catch (error) {
    return await handleScanCatch({ error, job, deps, project, requester, intervalMs, now, ctx });
  }
};

type CurrentProject = ProjectRow;

/** Whether an update job for the group is waiting or running (its push must not be mistaken for a human edit). */
const updateInFlight = async (
  deps: DepsScanDeps,
  projectId: string,
  groupKey: string,
): Promise<boolean> => {
  try {
    const existingId = await deps.updateQueue.getDeduplicationJobId(
      depsUpdateJobId(projectId, groupKey),
    );
    return existingId !== null;
  } catch {
    return true;
  }
};

/**
 * Refreshes open and `EDITED` PRs: merged → `MERGED`; closed → `CLOSED` and its targets' rows `DISMISSED`;
 * open with a head the bot did not push → `EDITED` (notified once, never touched again). Best effort per PR.
 */
const refreshPullRequests = async (
  deps: DepsScanDeps,
  github: NonNullable<DepsScanDeps["github"]>,
  octokit: Octokit,
  project: CurrentProject,
  manifestIdByPath: ReadonlyMap<string, string>,
): Promise<{
  counts: { merged: number; closed: number; edited: number };
  conflictedGroupKeys: Set<string>;
}> => {
  const { prisma } = deps;
  const counts = { merged: 0, closed: 0, edited: 0 };
  const conflictedGroupKeys = new Set<string>();
  const open = await prisma.dependencyPullRequest.findMany({
    where: { projectId: project.id, state: { in: ["OPEN", "EDITED"] } },
    select: {
      id: true,
      groupKey: true,
      number: true,
      htmlUrl: true,
      state: true,
      headSha: true,
      targets: true,
      closedAt: true,
    },
  });
  if (open.length === 0) {
    return { counts, conflictedGroupKeys };
  }

  const results = await mapWithConcurrency(
    open,
    async (pr) => {
      try {
        const state = await github.getPullRequestState(
          octokit,
          project.owner,
          project.name,
          pr.number,
        );
        if (!state) {
          return null;
        }
        const at = deps.now?.() ?? new Date();
        let next: "MERGED" | "CLOSED" | "EDITED" | null = null;
        if (state.state === "closed" && state.merged) {
          const changedCount = await prisma.$transaction(async (tx) => {
            const changed = await tx.dependencyPullRequest.updateMany({
              where: { id: pr.id, number: pr.number, state: { in: ["OPEN", "EDITED"] } },
              data: { state: "MERGED", closedAt: pr.closedAt ?? at },
            });
            if (changed.count > 0) {
              await tx.dependencyBranchWriteIntent.deleteMany({
                where: { projectId: project.id, groupKey: pr.groupKey },
              });
            }
            return changed.count;
          });
          if (changedCount === 0) {
            return null;
          }
          next = "MERGED";
        } else if (state.state === "closed") {
          const targetFilters = pr.targets.flatMap((target) => {
            const parsed = parseTarget(target);
            const manifestId = parsed ? manifestIdByPath.get(parsed.manifestPath) : undefined;
            return parsed && manifestId !== undefined && manifestId.length > 0
              ? [{ manifestId, name: parsed.name, targetVersion: parsed.version }]
              : [];
          });
          const changedCount = await prisma.$transaction(async (tx) => {
            const changed = await tx.dependencyPullRequest.updateMany({
              where: { id: pr.id, number: pr.number, state: { in: ["OPEN", "EDITED"] } },
              data: { state: "CLOSED", closedAt: pr.closedAt ?? at },
            });
            if (changed.count > 0) {
              if (targetFilters.length > 0) {
                await tx.dependencyUpdate.updateMany({
                  where: { projectId: project.id, status: "OUTDATED", OR: targetFilters },
                  data: { status: "DISMISSED" },
                });
              }
              await tx.dependencyBranchWriteIntent.deleteMany({
                where: { projectId: project.id, groupKey: pr.groupKey },
              });
            }
            return changed.count;
          });
          if (changedCount === 0) {
            return null;
          }
          next = "CLOSED";
        } else if (pr.state === "OPEN" && state.headSha !== pr.headSha) {
          if (await updateInFlight(deps, project.id, pr.groupKey)) {
            return null;
          }
          const intent = await prisma.dependencyBranchWriteIntent.findUnique({
            where: { projectId_groupKey: { projectId: project.id, groupKey: pr.groupKey } },
          });
          // A bot push can succeed before its job exhausts retries on PR API / DB failures.
          // Keep it eligible for automatic recovery; only the exact durable SHA is trusted.
          if (intent?.commitSha === state.headSha || intent?.previousHeadSha === state.headSha) {
            return null;
          }
          const changedCount = await prisma.$transaction(async (tx) => {
            const changed = await tx.dependencyPullRequest.updateMany({
              where: { id: pr.id, number: pr.number, state: "OPEN", headSha: pr.headSha },
              data: { state: "EDITED" },
            });
            if (changed.count > 0) {
              await tx.dependencyBranchWriteIntent.deleteMany({
                where: { projectId: project.id, groupKey: pr.groupKey },
              });
              await enqueuePullRequestNotificationIntents(
                tx,
                project,
                pr.id,
                "edited",
                `edited-${pr.number}`,
              );
            }
            return changed.count;
          });
          if (changedCount === 0) {
            return null;
          }
          next = "EDITED";
          await flushOutboxBestEffort(deps.prisma, deps.notifyQueue, {
            queue: DEPS_QUEUE_NAMES.scan,
            projectId: project.id,
            fullName: project.fullName,
          });
        } else if (
          pr.state === "OPEN" &&
          state.state === "open" &&
          state.headSha === pr.headSha &&
          state.conflicted
        ) {
          conflictedGroupKeys.add(pr.groupKey);
        }
        if (next) {
          await publish(deps.redis, project.userId, {
            type: "DEPS_PULL_REQUEST_UPDATED",
            projectId: project.id,
            fullName: project.fullName,
            groupKey: pr.groupKey,
            state: next,
            number: pr.number,
            htmlUrl: pr.htmlUrl,
          });
        }
        return next;
      } catch (error) {
        log.warn(
          { queue: DEPS_QUEUE_NAMES.scan, projectId: project.id, prNumber: pr.number, err: error },
          `${project.fullName}: could not refresh PR #${pr.number}: ${Error.isError(error) ? error.message : String(error)}`,
        );
        return null;
      }
    },
    4,
  );
  for (const next of results) {
    if (next === "MERGED") {
      counts.merged += 1;
    } else if (next === "CLOSED") {
      counts.closed += 1;
    } else if (next === "EDITED") {
      counts.edited += 1;
    }
  }
  return { counts, conflictedGroupKeys };
};

type OutdatedScanRow = Pick<
  Awaited<ReturnType<PrismaClient["dependencyUpdate"]["findMany"]>>[number],
  "id" | "manifestId" | "ecosystem" | "name" | "targetVersion" | "level" | "notifiedAt"
>;

/**
 * Digest notifications: OUTDATED rows not yet notified, at or above the project's `notificationLevel`. `notifiedAt` is
 * set in the transaction that stores durable outbox intents. Enqueue failures leave those intents for the
 * periodic dispatcher. The first scan records a silent baseline unless `notifyOnFirstScan`.
 */
const queueDigest = async (
  deps: DepsScanDeps,
  project: CurrentProject,
  outdated: OutdatedScanRow[],
  firstScan: boolean,
  at: Date,
): Promise<number> => {
  const fresh = outdated.filter((row) => row.notifiedAt === null);
  if (fresh.length === 0) {
    return 0;
  }
  const silent = firstScan && !project.notifyOnFirstScan;
  const eligible = silent
    ? fresh
    : fresh.filter((row) =>
        passesDependencyNotificationLevel(project.notificationLevel, row.level),
      );
  if (eligible.length === 0) {
    return 0;
  }
  const ids = eligible.map((row) => row.id);

  const jobs = await deps.prisma.$transaction(async (tx) => {
    const unclaimed = await tx.dependencyUpdate.findMany({
      where: { id: { in: ids }, notifiedAt: null },
      select: { id: true, targetVersion: true },
    });
    if (unclaimed.length === 0) {
      return [];
    }
    const claimed: { id: string; targetVersion: string | null }[] = [];
    for (let i = 0; i < unclaimed.length; i += UPDATE_BATCH_SIZE) {
      const batch = unclaimed.slice(i, i + UPDATE_BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async (row) => {
          const updated = await tx.dependencyUpdate.updateMany({
            where: { id: row.id, notifiedAt: null },
            data: { notifiedAt: at },
          });
          return updated.count > 0 ? row : null;
        }),
      );
      for (const row of results) {
        if (row !== null) {
          claimed.push(row);
        }
      }
    }
    if (claimed.length === 0) {
      return [];
    }
    const rules = silent ? [] : await rulesFor(tx, project.userId, "DEPENDENCY_UPDATES");
    const scanId = digestScanId(project.id, claimed);
    const claimedIds = claimed.map((row) => row.id);
    const intents = rules.map((rule): DepsNotifyJobData => ({
      ruleId: rule.id,
      projectId: project.id,
      kind: "digest",
      scanId,
      updateIds: claimedIds,
    }));
    await storeNotificationIntents(tx, intents);
    return intents;
  });
  if (jobs.length > 0) {
    await flushOutboxBestEffort(deps.prisma, deps.notifyQueue, {
      queue: DEPS_QUEUE_NAMES.scan,
      projectId: project.id,
      fullName: project.fullName,
    });
  }
  return jobs.length;
};

/**
 * AUTO_PR: a `deps-update` job for each group whose planned targets differ from its open PR's,
 * whose open PR is conflicted or has drifted base files (within `maxOpenPrs` for new PRs, while
 * already-`OPEN` PRs stay eligible for updates/rebases), or that has no PR yet; and for open PRs
 * whose group vanished (the job closes them). Requires the project to own PRs for the repository;
 * `EDITED` PRs are left alone.
 */
const queueAutoUpdates = async (
  deps: DepsScanDeps,
  project: CurrentProject,
  outdated: OutdatedScanRow[],
  analyzedManifests: readonly {
    detected: {
      path: string;
      ecosystem: "NPM" | "PYPI" | "DOCKER" | "GITHUB_ACTIONS";
      packageManager:
        | "NPM"
        | "PNPM"
        | "BUN"
        | "YARN"
        | "PIP"
        | "PIP_TOOLS"
        | "UV"
        | "POETRY"
        | "NONE";
      lockfilePath: string | null;
    };
  }[],
  manifestIds: ReadonlyMap<string, string>,
  snapshot: Pick<GitTreeSnapshot, "commitSha" | "entries" | "truncated">,
  conflictedGroupKeys: ReadonlySet<string>,
  mergedPrCount: number,
): Promise<number> => {
  const { prisma } = deps;
  const ownership = await prisma.dependencyPrOwner.findUnique({ where: { projectId: project.id } });
  if (!ownership || ownership.githubRepoId !== project.githubRepoId) {
    return 0;
  }
  const prs = await prisma.dependencyPullRequest.findMany({
    where: { projectId: project.id },
    select: { groupKey: true, state: true, targets: true, baseSha: true, baseFiles: true },
  });
  const entryShaByPath = new Map(snapshot.entries.map((entry) => [entry.path, entry.sha]));
  const manifestById = new Map(
    analyzedManifests.flatMap((m) => {
      const id = manifestIds.get(m.detected.path);
      return id !== undefined && id.length > 0
        ? [
            [
              id,
              {
                id,
                path: m.detected.path,
                ecosystem: m.detected.ecosystem,
                packageManager: m.detected.packageManager,
                lockfilePath: m.detected.lockfilePath,
              },
            ] as const,
          ]
        : [];
    }),
  );
  const items = outdated.flatMap((row) => {
    const manifest = manifestById.get(row.manifestId);
    if (!manifest || row.targetVersion === null || row.targetVersion.length === 0) {
      return [];
    }
    return [
      {
        ecosystem: row.ecosystem ?? manifest.ecosystem,
        name: row.name,
        manifestPath: manifest.path,
        level: row.level,
        row,
        manifest,
      },
    ];
  });
  const groups = groupUpdates(items, project.groupMode, project.maxOpenPrs);
  const prByGroup = new Map(prs.map((pr) => [pr.groupKey, pr]));
  const keys: string[] = [];
  for (const group of groups) {
    const pr = prByGroup.get(group.groupKey);
    if (pr?.state !== "OPEN" && !group.hasPrSlot) {
      continue;
    }
    const capability = groupCapability(
      [...new Map(group.updates.map((u) => [u.manifest.id, u.manifest])).values()].map((m) => ({
        path: m.path,
        packageManager: m.packageManager,
        lockfilePath: m.lockfilePath,
      })),
      { lockfileRegeneration: deps.lockfileRegeneration },
    );
    if (!capability.canCreatePr) {
      continue;
    }
    if (pr?.state === "EDITED") {
      continue;
    }
    const targets = [
      ...new Set(
        group.updates.flatMap((u) =>
          u.row.targetVersion === null
            ? []
            : [
                formatTarget({
                  manifestPath: u.manifestPath,
                  name: u.name,
                  toVersion: u.row.targetVersion,
                }),
              ],
        ),
      ),
    ].toSorted();
    if (
      pr?.state === "OPEN" &&
      pr.targets.length === targets.length &&
      pr.targets.toSorted().every((t, i) => t === targets[i])
    ) {
      const prBaseSha = pr.baseSha ?? null;
      const prBaseFiles = pr.baseFiles ?? [];
      const needsRebase =
        prBaseSha !== snapshot.commitSha &&
        (conflictedGroupKeys.has(group.groupKey) ||
          hasBaseFileDrift(prBaseFiles, entryShaByPath, snapshot.truncated) ||
          (prBaseSha === null && mergedPrCount > 0));
      if (!needsRebase) {
        continue;
      }
    }
    keys.push(group.groupKey);
  }
  const live = new Set(groups.map((g) => g.groupKey));
  for (const pr of prs) {
    if (pr.state === "OPEN" && !live.has(pr.groupKey)) {
      keys.push(pr.groupKey);
    }
  }
  if (keys.length === 0) {
    return 0;
  }
  try {
    await deps.updateQueue.addBulk(
      keys.map((groupKey) => ({
        name: DEPS_JOB_NAMES.update,
        data: { projectId: project.id, groupKey, trigger: "auto" as const },
        opts: deduplicatedJobOptions(
          depsUpdateJobId(project.id, groupKey),
          DEPS_UPDATE_PRIORITY.auto,
        ),
      })),
    );
    return keys.length;
  } catch (error) {
    log.warn(
      { queue: DEPS_QUEUE_NAMES.scan, projectId: project.id, err: error },
      `${project.fullName}: could not enqueue ${keys.length} auto-update job(s); next scan will reconcile`,
    );
    return 0;
  }
};
