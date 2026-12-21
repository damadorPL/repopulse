import { cache } from "react";

import { loadGitHubApps, prisma } from "@repopulse/db";
import type {
  AdvisorySeverity,
  DependencyEcosystem,
  DependencyKind,
  DependencyUpdateStatus,
  DepsGroupMode,
  DepsPrState,
  DepsRangeStrategy,
  DepsScanStatus,
  DepsUpdateLevel,
  DepsUpdateMode,
  NotificationLevel,
  PackageManager,
  SemverType,
  User as DbUser,
} from "@repopulse/db";
import { groupCapability, groupUpdates } from "@repopulse/deps";
import {
  createInstallationToken,
  createOctokit,
  getCollaboratorPermission,
  getRepoInstallation,
  getUserLoginById,
  GitHubAppAuthError,
  GitHubAppInstallationError,
  installUrl,
  permissionAtLeast,
} from "@repopulse/github";
import type { GitHubAppAuth } from "@repopulse/github";

import { readAllowBreakingRules, readIgnoreRules } from "@/lib/dependency-settings";
import type {
  AllowBreakingRuleValue,
  IgnoreRuleValue,
  LevelCounts,
} from "@/lib/dependency-settings";
import type { ActionErrorCode } from "@/server/action-result";

import { parseRepoSegment } from "./repository-settings";

/**
 * Read queries of the Dependencies pages and the server-only GitHub App checks shared by
 * the pages and `server/actions/dependencies.ts`. Every project query is scoped to `userId`: another
 * user's project resolves to `null` (→ `notFound()`). Not a `"use server"` module.
 */

/** GitHub calls made while rendering a page or running an action must not hang. */
const GITHUB_TIMEOUT_MS = 8000;

const timedFetch =
  (ms = GITHUB_TIMEOUT_MS): typeof globalThis.fetch =>
  async (input, init) =>
    await globalThis.fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) });

/** Owner avatar: the tracked repository's, else GitHub's avatar redirect for the login. */
const ownerAvatar = (owner: string, repositoryAvatar: string | null | undefined): string =>
  repositoryAvatar ?? `https://avatars.githubusercontent.com/${encodeURIComponent(owner)}`;

const emptyCounts = (): LevelCounts => ({ major: 0, minor: 0, patch: 0, other: 0 });

const addLevel = (counts: LevelCounts, level: SemverType | null, count: number): void => {
  if (level === "MAJOR") {
    counts.major += count;
  } else if (level === "MINOR") {
    counts.minor += count;
  } else if (level === "PATCH") {
    counts.patch += count;
  } else {
    counts.other += count;
  }
};

/** Display name of a user for "PRs are managed by …". */
export const userDisplayName = (user: {
  githubLogin: string | null;
  name: string | null;
}): string => user.githubLogin ?? user.name ?? "another RepoPulse user";

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export interface DependencyProjectListItem {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  avatarUrl: string;
  isPrivate: boolean;
  packageManagers: PackageManager[];
  outdated: LevelCounts;
  openPullRequests: { id: string; number: number; htmlUrl: string; groupKey: string }[];
  updateMode: DepsUpdateMode;
  groupMode: DepsGroupMode;
  maxOpenPrs: number;
  prOwner: PrOwnerView;
  manifests: Pick<
    DependencyManifestView,
    "id" | "path" | "ecosystem" | "packageManager" | "lockfilePath"
  >[];
  outdatedUpdates: Pick<
    DependencyUpdateView,
    | "manifestId"
    | "manifestPath"
    | "ecosystem"
    | "name"
    | "currentVersion"
    | "targetVersion"
    | "level"
    | "status"
  >[];
  pullRequests: Pick<DependencyPullRequestView, "groupKey" | "number" | "htmlUrl" | "state">[];
  lastScannedAt: Date | null;
  scanStatus: DepsScanStatus;
  scanError: string | null;
  /** The user tracks this repository's releases ("Tracked" badge). */
  tracked: boolean;
}

const resolvePrOwner = (
  projectId: string,
  ownerRecord:
    | { projectId: string; project: { user: { githubLogin: string | null; name: string | null } } }
    | null
    | undefined,
): PrOwnerView => {
  if (!ownerRecord) {
    return { kind: "none" };
  }
  return ownerRecord.projectId === projectId
    ? { kind: "self" }
    : { kind: "other", ownerName: userDisplayName(ownerRecord.project.user) };
};

/**
 * Shared projection + hydration for `getDependenciesListData`.
 */
const buildDependencyProjectListItems = (
  projects: {
    id: string;
    githubRepoId: bigint | number;
    owner: string;
    name: string;
    fullName: string;
    isPrivate: boolean;
    repositoryId: string | null;
    updateMode: DepsUpdateMode;
    groupMode?: DepsGroupMode;
    maxOpenPrs?: number;
    lastScannedAt: Date | null;
    scanStatus: DepsScanStatus;
    scanError: string | null;
    prOwnership: { projectId: string } | null;
    repository: { avatarUrl: string | null } | null;
    manifests: {
      id?: string;
      path?: string;
      ecosystem?: DependencyEcosystem;
      packageManager: PackageManager;
      lockfilePath?: string | null;
    }[];
    updates?: {
      manifestId: string;
      ecosystem?: DependencyEcosystem | null;
      name: string;
      currentVersion: string | null;
      targetVersion: string | null;
      level: SemverType | null;
      status: DependencyUpdateStatus;
    }[];
    pullRequests: {
      id: string;
      number: number;
      htmlUrl: string;
      groupKey: string;
      state?: DepsPrState;
    }[];
  }[],
  owners: {
    githubRepoId: bigint | number;
    projectId: string;
    project: { user: { githubLogin: string | null; name: string | null } };
  }[],
  trackedRepoIds: ReadonlySet<string>,
): DependencyProjectListItem[] => {
  const ownerByRepoId = new Map(owners.map((owner) => [Number(owner.githubRepoId), owner]));

  return projects.map((project) => {
    const manifestById = new Map(project.manifests.map((m) => [m.id ?? m.packageManager, m]));
    const ownerRecord = project.prOwnership
      ? null
      : ownerByRepoId.get(Number(project.githubRepoId));
    const prOwner: PrOwnerView = project.prOwnership
      ? { kind: "self" }
      : resolvePrOwner(project.id, ownerRecord);
    const outdated = emptyCounts();
    for (const u of project.updates ?? []) {
      addLevel(outdated, u.level, 1);
    }
    return {
      id: project.id,
      owner: project.owner,
      name: project.name,
      fullName: project.fullName,
      avatarUrl: ownerAvatar(project.owner, project.repository?.avatarUrl),
      isPrivate: project.isPrivate,
      packageManagers: [...new Set(project.manifests.map((m) => m.packageManager))].toSorted(),
      outdated,
      openPullRequests: project.pullRequests
        .filter((pr) => (pr.state ?? "OPEN") === "OPEN")
        .map((pr) => ({
          id: pr.id,
          number: pr.number,
          htmlUrl: pr.htmlUrl,
          groupKey: pr.groupKey,
        })),
      updateMode: project.updateMode,
      groupMode: project.groupMode ?? "SEPARATE_MAJORS",
      maxOpenPrs: project.maxOpenPrs ?? 5,
      prOwner,
      manifests: project.manifests.map((m) => ({
        id: m.id ?? m.packageManager,
        path: m.path ?? "",
        ecosystem: m.ecosystem ?? "NPM",
        packageManager: m.packageManager,
        lockfilePath: m.lockfilePath ?? null,
      })),
      outdatedUpdates: (project.updates ?? []).map((u) => {
        const manifest = manifestById.get(u.manifestId);
        return {
          manifestId: u.manifestId,
          manifestPath: manifest?.path ?? "",
          ecosystem: u.ecosystem ?? manifest?.ecosystem ?? "NPM",
          name: u.name,
          currentVersion: u.currentVersion,
          targetVersion: u.targetVersion,
          level: u.level,
          status: u.status,
        };
      }),
      pullRequests: project.pullRequests.map((pr) => ({
        groupKey: pr.groupKey,
        number: pr.number,
        htmlUrl: pr.htmlUrl,
        state: pr.state ?? "OPEN",
      })),
      lastScannedAt: project.lastScannedAt,
      scanStatus: project.scanStatus,
      scanError: project.scanError,
      tracked: project.repositoryId !== null && trackedRepoIds.has(project.repositoryId),
    };
  });
};

const fetchPrOwnersForProjects = async (
  projects: readonly {
    updateMode: DepsUpdateMode;
    prOwnership: { projectId: string } | null;
    githubRepoId: bigint | number;
  }[],
) => {
  const unownedRepoIds = [
    ...new Set(
      projects
        .filter(
          (project) =>
            project.updateMode !== "NOTIFY" &&
            !project.prOwnership &&
            (typeof project.githubRepoId === "bigint" || typeof project.githubRepoId === "number"),
        )
        .map((project) => BigInt(project.githubRepoId)),
    ),
  ];
  return unownedRepoIds.length > 0
    ? await prisma.dependencyPrOwner.findMany({
        where: { githubRepoId: { in: unownedRepoIds } },
        select: {
          githubRepoId: true,
          projectId: true,
          project: { select: { user: { select: { githubLogin: true, name: true } } } },
        },
      })
    : [];
};

const DEPENDENCY_PROJECT_LIST_SELECT = {
  id: true,
  githubRepoId: true,
  owner: true,
  name: true,
  fullName: true,
  isPrivate: true,
  repositoryId: true,
  updateMode: true,
  groupMode: true,
  maxOpenPrs: true,
  lastScannedAt: true,
  scanStatus: true,
  scanError: true,
  prOwnership: { select: { projectId: true } },
  repository: { select: { avatarUrl: true } },
  manifests: {
    select: { id: true, path: true, ecosystem: true, packageManager: true, lockfilePath: true },
  },
  updates: {
    where: { status: "OUTDATED" as const },
    orderBy: [{ name: "asc" as const }, { kind: "asc" as const }],
    select: {
      manifestId: true,
      ecosystem: true,
      name: true,
      currentVersion: true,
      targetVersion: true,
      level: true,
      status: true,
    },
  },
  pullRequests: {
    orderBy: { openedAt: "asc" as const },
    select: { id: true, number: true, htmlUrl: true, groupKey: true, state: true },
  },
};

/**
 * Combined loader for `/dependencies`: fetches `dependencyProject` and `userSubscription` once each
 * instead of querying both tables separately for the list and the "Add projects" dialog.
 */
export const getDependenciesListData = async (
  userId: string,
): Promise<{
  projects: DependencyProjectListItem[];
  addable: AddableSubscription[];
}> => {
  const [projects, subscriptions] = await Promise.all([
    prisma.dependencyProject.findMany({
      where: { userId },
      orderBy: { fullName: "asc" },
      select: DEPENDENCY_PROJECT_LIST_SELECT,
    }),
    prisma.userSubscription.findMany({
      where: { userId },
      select: {
        id: true,
        repositoryId: true,
        repository: {
          select: { githubRepoId: true, fullName: true, description: true, avatarUrl: true },
        },
      },
    }),
  ]);

  const owners = await fetchPrOwnersForProjects(projects);
  const tracked = new Set(subscriptions.map((s) => s.repositoryId));
  const taken = new Set(projects.map((p) => Number(p.githubRepoId)));
  const addable: AddableSubscription[] = subscriptions
    .filter((s) => !taken.has(Number(s.repository.githubRepoId)))
    .map((s) => ({
      subscriptionId: s.id,
      fullName: s.repository.fullName,
      description: s.repository.description,
      avatarUrl: s.repository.avatarUrl,
    }))
    .toSorted((a, b) => a.fullName.localeCompare(b.fullName, undefined, { sensitivity: "base" }));

  return {
    projects: buildDependencyProjectListItems(projects, owners, tracked),
    addable,
  };
};

export interface AddableSubscription {
  subscriptionId: string;
  fullName: string;
  description: string | null;
  avatarUrl: string | null;
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

export interface DependencyManifestView {
  id: string;
  path: string;
  ecosystem: DependencyEcosystem;
  packageManager: PackageManager;
  lockfilePath: string | null;
  workspaceRoot: string | null;
  dependencyCount: number;
  warnings: string[];
}

export interface DependencyUpdateView {
  id: string;
  manifestId: string;
  manifestPath: string;
  ecosystem: DependencyEcosystem;
  name: string;
  kind: DependencyKind;
  group: string;
  declared: string;
  currentVersion: string | null;
  wantedVersion: string | null;
  targetVersion: string | null;
  latestVersion: string | null;
  level: SemverType | null;
  status: DependencyUpdateStatus;
  targetReleasedAt: Date | null;
  sourceRepoUrl: string | null;
}

export interface DependencyPullRequestView {
  id: string;
  groupKey: string;
  branch: string;
  number: number;
  htmlUrl: string;
  state: DepsPrState;
  targets: string[];
  openedAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
}

interface DependencyProjectSettings {
  githubAppId: number | null;
  updateMode: DepsUpdateMode;
  maxUpdateLevel: DepsUpdateLevel;
  includePrereleases: boolean;
  minReleaseAgeDays: number;
  groupMode: DepsGroupMode;
  rangeStrategy: DepsRangeStrategy;
  maxOpenPrs: number;
  scanIntervalHours: number;
  notificationLevel: NotificationLevel;
  ignoreRules: IgnoreRuleValue[];
  allowBreakingRules: AllowBreakingRuleValue[];
  manifestPaths: string[];
  commitPrefix: string;
}

export type PrOwnerView =
  | { kind: "none" }
  | { kind: "self" }
  /** Another user's project opens the PRs of this repository. */
  | { kind: "other"; ownerName: string };

export interface DependencyAdvisoryView {
  id: string;
  manifestId: string;
  manifestPath: string;
  ecosystem: DependencyEcosystem;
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
  firstSeenAt: Date;
  dismissedAt: Date | null;
}

export interface DependencyProjectDetail {
  id: string;
  githubRepoId: number;
  owner: string;
  name: string;
  fullName: string;
  avatarUrl: string;
  defaultBranch: string;
  isPrivate: boolean;
  repositoryId: string | null;
  tracked: boolean;
  settings: DependencyProjectSettings;
  lastScannedAt: Date | null;
  nextScanAt: Date | null;
  scanStatus: DepsScanStatus;
  scanError: string | null;
  createdAt: Date;
  manifests: DependencyManifestView[];
  updates: DependencyUpdateView[];
  advisories: DependencyAdvisoryView[];
  pullRequests: DependencyPullRequestView[];
  prOwner: PrOwnerView;
  /** Lower-cased full names of every repository the user tracks ("Track releases" is hidden for them). */
  trackedFullNames: string[];
}

/**
 * The signed-in user's project `owner/name` (case-insensitive), or `null` when the user has no such
 * project. Rows of another user can never match: `userId` is part of the lookup.
 */
export const getDependencyProject = async (
  userId: string,
  owner: string,
  name: string,
): Promise<DependencyProjectDetail | null> => {
  const ownerName = parseRepoSegment(owner);
  const repoName = parseRepoSegment(name);
  if (ownerName === null || repoName === null) {
    return null;
  }

  const targetFullName = `${ownerName}/${repoName}`;
  const targetFullNameLower = targetFullName.toLowerCase();
  const projectCandidates = await prisma.dependencyProject.findMany({
    where: { userId, fullName: { equals: targetFullName, mode: "insensitive" } },
    take: 5,
    include: {
      repository: { select: { avatarUrl: true } },
      manifests: { orderBy: { path: "asc" } },
      updates: { orderBy: [{ name: "asc" }, { kind: "asc" }] },
      advisories: {
        orderBy: [{ dismissedAt: "asc" }, { severity: "asc" }, { packageName: "asc" }],
      },
      pullRequests: { orderBy: { openedAt: "desc" } },
    },
  });
  const project =
    projectCandidates.find((p) => p.fullName.toLowerCase() === targetFullNameLower) ?? null;
  if (!project) {
    return null;
  }

  const [owner_, subscriptions] = await Promise.all([
    prisma.dependencyPrOwner.findUnique({
      where: { githubRepoId: project.githubRepoId },
      select: {
        projectId: true,
        project: { select: { user: { select: { githubLogin: true, name: true } } } },
      },
    }),
    prisma.userSubscription.findMany({
      where: { userId },
      select: { repositoryId: true, repository: { select: { fullName: true } } },
    }),
  ]);
  const manifestById = new Map(project.manifests.map((m) => [m.id, m]));
  const prOwner = resolvePrOwner(project.id, owner_);

  return {
    id: project.id,
    githubRepoId: Number(project.githubRepoId),
    owner: project.owner,
    name: project.name,
    fullName: project.fullName,
    avatarUrl: ownerAvatar(project.owner, project.repository?.avatarUrl),
    defaultBranch: project.defaultBranch,
    isPrivate: project.isPrivate,
    repositoryId: project.repositoryId,
    tracked:
      project.repositoryId !== null &&
      subscriptions.some((s) => s.repositoryId === project.repositoryId),
    settings: {
      githubAppId: project.githubAppId,
      updateMode: project.updateMode,
      maxUpdateLevel: project.maxUpdateLevel,
      includePrereleases: project.includePrereleases,
      minReleaseAgeDays: project.minReleaseAgeDays,
      groupMode: project.groupMode,
      rangeStrategy: project.rangeStrategy,
      maxOpenPrs: project.maxOpenPrs,
      scanIntervalHours: project.scanIntervalHours,
      notificationLevel: project.notificationLevel,
      ignoreRules: readIgnoreRules(project.ignoreRules),
      allowBreakingRules: readAllowBreakingRules(project.allowBreakingRules),
      manifestPaths: project.manifestPaths,
      commitPrefix: project.commitPrefix,
    },
    lastScannedAt: project.lastScannedAt,
    nextScanAt: project.nextScanAt,
    scanStatus: project.scanStatus,
    scanError: project.scanError,
    createdAt: project.createdAt,
    manifests: project.manifests.map((m) => ({
      id: m.id,
      path: m.path,
      ecosystem: m.ecosystem,
      packageManager: m.packageManager,
      lockfilePath: m.lockfilePath,
      workspaceRoot: m.workspaceRoot,
      dependencyCount: m.dependencyCount,
      warnings: m.warnings,
    })),
    updates: project.updates.map((u) => {
      const manifest = manifestById.get(u.manifestId);
      return {
        id: u.id,
        manifestId: u.manifestId,
        manifestPath: manifest?.path ?? "",
        ecosystem: u.ecosystem ?? manifest?.ecosystem ?? "NPM",
        name: u.name,
        kind: u.kind,
        group: u.group,
        declared: u.declared,
        currentVersion: u.currentVersion,
        wantedVersion: u.wantedVersion,
        targetVersion: u.targetVersion,
        latestVersion: u.latestVersion,
        level: u.level,
        status: u.status,
        targetReleasedAt: u.targetReleasedAt,
        sourceRepoUrl: u.sourceRepoUrl,
      };
    }),
    advisories: (project.advisories ?? []).map((a) => ({
      id: a.id,
      manifestId: a.manifestId,
      manifestPath: manifestById.get(a.manifestId)?.path ?? "",
      ecosystem: a.ecosystem,
      packageName: a.packageName,
      installedVersion: a.installedVersion,
      isDirect: a.isDirect,
      advisoryId: a.advisoryId,
      aliases: a.aliases,
      severity: a.severity,
      cvssScore: a.cvssScore,
      summary: a.summary,
      advisoryUrl: a.advisoryUrl,
      fixedVersion: a.fixedVersion,
      firstSeenAt: a.firstSeenAt,
      dismissedAt: a.dismissedAt,
    })),
    pullRequests: project.pullRequests.map((pr) => ({
      id: pr.id,
      groupKey: pr.groupKey,
      branch: pr.branch,
      number: pr.number,
      htmlUrl: pr.htmlUrl,
      state: pr.state,
      targets: pr.targets,
      openedAt: pr.openedAt,
      updatedAt: pr.updatedAt,
      closedAt: pr.closedAt,
    })),
    prOwner,
    trackedFullNames: subscriptions.map((s) => s.repository.fullName.toLowerCase()),
  };
};

export interface RepositoryDependencySummary {
  projectId: string;
  fullName: string;
  outdated: LevelCounts;
  lastScannedAt: Date | null;
  scanStatus: DepsScanStatus;
}

/** The user's project for a tracked repository (repository settings card), or `null`. */
export const getDependencyProjectForRepository = async (
  userId: string,
  repositoryId: string,
): Promise<RepositoryDependencySummary | null> => {
  const repository = await prisma.repository.findUnique({
    where: { id: repositoryId },
    select: { githubRepoId: true },
  });
  if (!repository) {
    return null;
  }
  const project = await prisma.dependencyProject.findFirst({
    where: { userId, OR: [{ githubRepoId: repository.githubRepoId }, { repositoryId }] },
    select: { id: true, fullName: true, lastScannedAt: true, scanStatus: true },
  });
  if (!project) {
    return null;
  }
  const counts = await prisma.dependencyUpdate.groupBy({
    by: ["level"],
    where: { projectId: project.id, status: "OUTDATED" },
    _count: { _all: true },
  });
  const outdated = emptyCounts();
  for (const row of counts) {
    addLevel(outdated, row.level, row._count._all);
  }
  return {
    projectId: project.id,
    fullName: project.fullName,
    outdated,
    lastScannedAt: project.lastScannedAt,
    scanStatus: project.scanStatus,
  };
};

// ---------------------------------------------------------------------------
// GitHub App (server-only, shared by pages and actions)
// ---------------------------------------------------------------------------

interface AppCredentials {
  auth: GitHubAppAuth;
  slug: string;
  owner: string | null;
}

export interface AvailableGitHubApp {
  appId: number;
  slug: string;
  owner: string | null;
}

/** Lists configured GitHub Apps for UI pickers without decrypting private keys. */
export const listAvailableGitHubApps = async (): Promise<AvailableGitHubApp[]> =>
  await prisma.gitHubApp.findMany({
    select: { appId: true, slug: true, owner: true },
    orderBy: [{ createdAt: "asc" }, { appId: "asc" }],
  });

export type AllAppCredentialsResult =
  | { state: "ok"; apps: AppCredentials[]; unreadableAppIds: number[] }
  | { state: "not_configured" }
  /** Stored keys can't be decrypted (`TOKEN_ENCRYPTION_KEY` changed). */
  | { state: "unreadable" };

/**
 * Orders configured GitHub Apps for a repository:
 * 1. Pinned/remembered `preferredAppId` (if any)
 * 2. Apps whose `owner` matches `repoOwner` (case-insensitive)
 * 3. Remaining Apps in creation order.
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

export const loadAllAppCredentials = async (): Promise<AllAppCredentialsResult> => {
  const { apps, unreadableAppIds } = await loadGitHubApps(prisma);
  if (apps.length === 0 && unreadableAppIds.length === 0) {
    return { state: "not_configured" };
  }
  if (apps.length === 0) {
    return { state: "unreadable" };
  }
  return {
    state: "ok",
    apps: apps.map((settings) => ({
      auth: { appId: settings.appId, privateKey: settings.privateKey },
      slug: settings.slug,
      owner: settings.owner,
    })),
    unreadableAppIds,
  };
};

interface AppInstallOption {
  appId: number;
  slug: string;
  owner: string | null;
  installUrl: string;
}

export type AppRepoStatus =
  | { state: "not_configured" }
  | { state: "not_installed"; installUrl: string; installOptions: AppInstallOption[] }
  | {
      state: "installed";
      appId: number;
      appSlug: string;
      installationId: number;
      accountLogin: string;
    }
  /** GitHub did not answer, or the App credentials are broken: shown as a hint, never blocking the page. */
  | { state: "unknown"; message: string };

/**
 * Whether any configured App is installed on `owner/name`, for the project page banner (memoized
 * per render). Probes `preferredAppId` first, then owner-matched Apps, then remaining Apps. For
 * "not installed", the install links pre-select the repository when the owner's numeric account id
 * can be resolved with the viewer's token.
 */
export const getAppRepoStatus = cache(
  async (
    owner: string,
    name: string,
    githubRepoId: number,
    accessToken?: string | (() => Promise<string | undefined>),
    preferredAppId?: number | null,
  ): Promise<AppRepoStatus> => {
    const credentials = await loadAllAppCredentials();
    if (credentials.state === "not_configured") {
      return { state: "not_configured" };
    }
    if (credentials.state === "unreadable") {
      return {
        state: "unknown",
        message: "The GitHub App key can't be read. Ask the administrator to re-enter it.",
      };
    }
    const ordered = orderApps(credentials.apps, owner, preferredAppId);
    const fetch = timedFetch();
    let firstAuthError: string | null = null;
    let sawNetworkError = false;
    for (const app of ordered) {
      try {
        const installation = await getRepoInstallation(app.auth, owner, name, { fetch });
        if (installation) {
          return {
            state: "installed",
            appId: app.auth.appId,
            appSlug: app.slug,
            ...installation,
          };
        }
      } catch (error) {
        if (error instanceof GitHubAppAuthError) {
          firstAuthError ??= error.message;
          continue;
        }
        sawNetworkError = true;
        console.warn(
          `[dependencies] could not read the App installation of ${owner}/${name} (app ${app.slug})`,
          error instanceof Error ? error.message : error,
        );
      }
    }
    if (firstAuthError !== null || sawNetworkError) {
      return {
        state: "unknown",
        message: firstAuthError ?? "GitHub did not answer. Reload the page to check again.",
      };
    }
    let targetId: number | undefined;
    try {
      const resolvedToken = typeof accessToken === "function" ? await accessToken() : accessToken;
      const octokit = createOctokit({ accessToken: resolvedToken, fetch: timedFetch(5000) });
      const userResponse = await octokit.rest.users.getByUsername({ username: owner });
      targetId = userResponse.data.id;
    } catch {
      targetId = undefined;
    }
    const installOptions: AppInstallOption[] = ordered.map((app) => ({
      appId: app.auth.appId,
      slug: app.slug,
      owner: app.owner,
      installUrl: installUrl(app.slug, githubRepoId, targetId),
    }));
    const firstOption = installOptions[0];
    return {
      state: "not_installed",
      installUrl: firstOption?.installUrl ?? installUrl(ordered[0]!.slug, githubRepoId, targetId),
      installOptions,
    };
  },
);

export type RepoAccessCheck =
  | { ok: true; installationId: number; appId: number }
  | { ok: false; code: ActionErrorCode; message: string };

/**
 * RepoPulse never takes the installation's word for who may use it: a configured App must be
 * installed on the repository, and the user (by `githubLogin`, re-resolved from `githubId` on a 404)
 * must have at least `min` permission, checked with an installation token narrowed to the repository.
 */
export const checkRepoAccess = async (
  user: Pick<DbUser, "id" | "githubId" | "githubLogin">,
  repo: { owner: string; name: string; githubRepoId: number },
  min: "read" | "write",
  preferredAppId?: number | null,
): Promise<RepoAccessCheck> => {
  const fullName = `${repo.owner}/${repo.name}`;
  const credentials = await loadAllAppCredentials();
  if (credentials.state === "not_configured") {
    return {
      ok: false,
      code: "UNAVAILABLE",
      message: "The RepoPulse GitHub App is not set up. Ask the administrator to set it up first.",
    };
  }
  if (credentials.state === "unreadable") {
    return {
      ok: false,
      code: "UNAVAILABLE",
      message: "The GitHub App key can't be read. Ask the administrator to re-enter it.",
    };
  }
  const ordered = orderApps(credentials.apps, repo.owner, preferredAppId);
  const fetch = timedFetch();
  let firstAuthError: GitHubAppAuthError | GitHubAppInstallationError | null = null;

  for (const app of ordered) {
    try {
      const installation = await getRepoInstallation(app.auth, repo.owner, repo.name, { fetch });
      if (!installation) {
        continue;
      }
      const { token } = await createInstallationToken(
        app.auth,
        installation.installationId,
        { repositoryIds: [repo.githubRepoId], permissions: { metadata: "read" } },
        { fetch },
      );
      const octokit = createOctokit({ accessToken: token, fetch });
      let permission =
        user.githubLogin !== null && user.githubLogin !== ""
          ? await getCollaboratorPermission(octokit, repo.owner, repo.name, user.githubLogin)
          : null;
      if (!permissionAtLeast(permission, min)) {
        // Logins can change: re-resolve it from the immutable id and try once more.
        const login = await getUserLoginById(octokit, user.githubId);
        if (login !== null && login !== "" && login !== user.githubLogin) {
          permission = await getCollaboratorPermission(octokit, repo.owner, repo.name, login);
          try {
            await prisma.user.update({ where: { id: user.id }, data: { githubLogin: login } });
          } catch {
            // Best-effort login refresh; permission check already succeeded.
          }
        }
      }
      if (!permissionAtLeast(permission, min)) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message:
            min === "write"
              ? `Update pull requests need write access to ${fullName}, which your GitHub account doesn't have.`
              : `Your GitHub account can't read ${fullName}.`,
        };
      }
      return { ok: true, installationId: installation.installationId, appId: app.auth.appId };
    } catch (error) {
      if (error instanceof GitHubAppAuthError || error instanceof GitHubAppInstallationError) {
        firstAuthError ??= error;
        continue;
      }
      throw error;
    }
  }

  if (firstAuthError !== null) {
    return { ok: false, code: "UNAVAILABLE", message: firstAuthError.message };
  }
  return {
    ok: false,
    code: "CONFLICT",
    message: `Install a RepoPulse GitHub App on ${fullName} first.`,
  };
};

// ---------------------------------------------------------------------------
// Pull request plan (project page)
// ---------------------------------------------------------------------------

export interface PlannedPullRequest {
  groupKey: string;
  isMajor: boolean;
  updates: {
    name: string;
    manifestPath: string;
    from: string | null;
    to: string;
    level: SemverType | null;
  }[];
  /** Lockfiles the update regenerates (in the sandbox). */
  lockfiles: string[];
  /** The PR currently recorded for this group, if any. */
  pullRequest: { number: number; htmlUrl: string; state: DepsPrState } | null;
  /** `null` = the button is enabled (write permission is still checked on click). */
  disabledReason: string | null;
}

export interface PlanPullRequestsInput {
  settings: Pick<DependencyProjectSettings, "updateMode" | "groupMode" | "maxOpenPrs">;
  prOwner: PrOwnerView;
  manifests: Pick<
    DependencyManifestView,
    "id" | "path" | "ecosystem" | "packageManager" | "lockfilePath"
  >[];
  updates: Pick<
    DependencyUpdateView,
    | "manifestId"
    | "manifestPath"
    | "ecosystem"
    | "name"
    | "currentVersion"
    | "targetVersion"
    | "level"
    | "status"
  >[];
  pullRequests: Pick<DependencyPullRequestView, "groupKey" | "number" | "htmlUrl" | "state">[];
}

/**
 * The planned update pull requests of a project: `groupUpdates` over its `OUTDATED` rows, each with
 * `groupCapability` (lockfile regeneration is available when the deps-worker heartbeat reports a reachable
 * sandbox, see `readLockfileRegenerationAvailable`) and
 * the reason "Create PR" is disabled, first match wins: notify mode, App missing / not installed, PRs
 * owned by another project, check-only package manager, an edited PR, no free slot.
 */
export const planPullRequests = (
  project: PlanPullRequestsInput,
  app: AppRepoStatus,
  options: { lockfileRegeneration: boolean },
): PlannedPullRequest[] => {
  const manifests = new Map(project.manifests.map((m) => [m.id, m]));
  const outdated: (PlanPullRequestsInput["updates"][number] & { targetVersion: string })[] = [];
  for (const u of project.updates) {
    if (u.status === "OUTDATED" && u.targetVersion !== null && u.targetVersion !== "") {
      outdated.push({
        manifestId: u.manifestId,
        manifestPath: u.manifestPath,
        ecosystem: u.ecosystem,
        name: u.name,
        currentVersion: u.currentVersion,
        targetVersion: u.targetVersion,
        level: u.level,
        status: u.status,
      });
    }
  }
  const groups = groupUpdates(outdated, project.settings.groupMode, project.settings.maxOpenPrs);
  return groups.map((group) => {
    const groupManifests = [...new Set(group.updates.map((u) => u.manifestId))].flatMap((id) => {
      const manifest = manifests.get(id);
      return manifest
        ? [
            {
              path: manifest.path,
              packageManager: manifest.packageManager,
              lockfilePath: manifest.lockfilePath,
            },
          ]
        : [];
    });
    const capability = groupCapability(groupManifests, {
      lockfileRegeneration: options.lockfileRegeneration,
    });
    const record = project.pullRequests.find((pr) => pr.groupKey === group.groupKey) ?? null;
    const open = record?.state === "OPEN";
    let disabledReason: string | null = null;
    if (project.settings.updateMode === "NOTIFY") {
      disabledReason = "This project only notifies. Choose a pull request mode in Settings.";
    } else if (app.state === "not_configured") {
      disabledReason = "The administrator has not set up the RepoPulse GitHub App.";
    } else if (app.state === "not_installed") {
      disabledReason = "Install the RepoPulse GitHub App on this repository first.";
    } else if (project.prOwner.kind === "other") {
      disabledReason = `PRs are managed by another RepoPulse user (${project.prOwner.ownerName}).`;
    } else if (project.prOwner.kind === "none") {
      disabledReason = "Save a pull request mode in Settings to manage this repository's PRs.";
    } else if (!capability.canCreatePr) {
      disabledReason = capability.reason;
    } else if (record?.state === "EDITED") {
      disabledReason =
        "Someone else pushed to this pull request, so RepoPulse no longer updates it.";
    } else if (!open && !group.hasPrSlot) {
      disabledReason = `Waiting for a free slot (at most ${project.settings.maxOpenPrs} open pull requests).`;
    }
    return {
      groupKey: group.groupKey,
      isMajor: group.isMajor,
      updates: group.updates.map((u) => ({
        name: u.name,
        manifestPath: u.manifestPath,
        from: u.currentVersion,
        to: u.targetVersion,
        level: u.level,
      })),
      lockfiles: capability.lockfiles,
      pullRequest: record
        ? { number: record.number, htmlUrl: record.htmlUrl, state: record.state }
        : null,
      disabledReason,
    };
  });
};

/**
 * Planned update pull requests for a `/dependencies` list row, without making per-repository GitHub
 * API calls on list render (installation & write access are verified on click).
 */
export const planListPullRequests = (
  project: DependencyProjectListItem,
  options: { appConfigured: boolean; lockfileRegeneration: boolean },
): PlannedPullRequest[] => {
  if (project.updateMode === "NOTIFY") {
    return [];
  }
  const app: AppRepoStatus = options.appConfigured
    ? { state: "unknown", message: "" }
    : { state: "not_configured" };
  return planPullRequests(
    {
      settings: {
        updateMode: project.updateMode,
        groupMode: project.groupMode,
        maxOpenPrs: project.maxOpenPrs,
      },
      prOwner: project.prOwner,
      manifests: project.manifests,
      updates: project.outdatedUpdates,
      pullRequests: project.pullRequests,
    },
    app,
    { lockfileRegeneration: options.lockfileRegeneration },
  );
};
