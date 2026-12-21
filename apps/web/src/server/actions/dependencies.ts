"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";

import { prisma } from "@repopulse/db";
import type { DepsScanStatus, DepsUpdateMode, Prisma } from "@repopulse/db";
import {
  allowBreakingRuleSchema,
  groupCapability,
  groupUpdates,
  ignorePatternMatches,
  ignoreRuleSchema,
  ignoreRulesSchema,
  isValidGroupKey,
  isValidRange,
  MAX_IGNORE_RULES,
  satisfiesRange,
  SCAN_COOLDOWN_MS,
} from "@repopulse/deps";
import type { DependencyEcosystem, PackageManager, RangeSyntax } from "@repopulse/deps";
import {
  createAppOctokit,
  createOctokit,
  getRepoInstallation,
  GitHubAppAuthError,
  GitHubAppInstallationError,
  isGitHubHttpError,
  parseRepoInput,
  toRateLimitError,
} from "@repopulse/github";
import {
  createDepsScanQueue,
  createDepsUpdateQueue,
  DEPS_JOB_NAMES,
  DEPS_SCAN_PRIORITY,
  DEPS_UPDATE_PRIORITY,
  depsScanJobId,
  depsUpdateJobId,
  enqueueDeduplicated,
} from "@repopulse/queue";
import type { DepsScanQueue, DepsScanTrigger, DepsUpdateQueue } from "@repopulse/queue";

import { getCurrentUserOrThrow } from "@/lib/auth";
import {
  readAllowBreakingRules,
  readIgnoreRules,
  sameAllowBreakingRule,
  sameIgnoreRule,
} from "@/lib/dependency-settings";
import type { AllowBreakingRuleValue, IgnoreRuleValue } from "@/lib/dependency-settings";
import {
  addDependencyProjectsInput,
  allowBreakingDependencyInput,
  createPullRequestInput,
  dependencySettingsInput,
  dismissAdvisoryInput,
  ignoreDependencyInput,
  projectIdInput,
} from "@/lib/dependency-settings-schema";
import type {
  AddDependencyProjectsInput,
  AllowBreakingDependencyInput,
  DependencySettingsInput,
  DismissAdvisoryInput,
  IgnoreDependencyInput,
} from "@/lib/dependency-settings-schema";
import { normalizeWatchedPath } from "@/lib/watched-paths";
import {
  fail,
  invalidInput,
  loadGitHubToken,
  isUniqueConstraintError,
  ok,
  toActionError,
} from "@/server/action-result";
import type { ActionResult } from "@/server/action-result";
import {
  getDepsDefaultScanIntervalHours,
  isDepsEnabled,
  readLockfileRegenerationAvailable,
} from "@/server/deps-status";
import {
  checkRepoAccess,
  loadAllAppCredentials,
  orderApps,
  userDisplayName,
} from "@/server/queries/dependencies";
import {
  getRedis,
  isRealtimeConfigured,
  RealtimeUnavailableError,
  withRedisTimeout,
} from "@/server/realtime";

/**
 * Server Actions of the Dependencies module. Every action is scoped to the signed-in
 * user's own projects (`{ id, userId }`), validates with `z.strictObject()` Zod schemas and returns
 * `ActionResult<T>`. Scans and update pull requests run in `deps-worker`; these only enqueue.
 */

const DISABLED_MESSAGE = "Dependency checks are turned off by the administrator.";

// ---------------------------------------------------------------------------
// Queue producers (deps-scan, deps-update)
// ---------------------------------------------------------------------------

declare global {
  var repopulseDepsScanQueue: DepsScanQueue | undefined;
  var repopulseDepsUpdateQueue: DepsUpdateQueue | undefined;
}

const getDepsScanQueue = (): DepsScanQueue => {
  globalThis.repopulseDepsScanQueue ??= createDepsScanQueue(getRedis(), (failure) => {
    console.error(`[deps-scan] queue error: ${failure.message}`);
  });
  return globalThis.repopulseDepsScanQueue;
};

const getDepsUpdateQueue = (): DepsUpdateQueue => {
  globalThis.repopulseDepsUpdateQueue ??= createDepsUpdateQueue(getRedis(), (failure) => {
    console.error(`[deps-update] queue error: ${failure.message}`);
  });
  return globalThis.repopulseDepsUpdateQueue;
};

/**
 * Queues a priority `deps-scan`. Deduplication (`deps-scan-{projectId}`, `keepLastIfActive: true`)
 * takes over an already-queued scan (data and priority) instead of dropping it, and schedules a
 * follow-up if one is currently active. Throws {@link RealtimeUnavailableError} when Redis is not
 * configured or does not answer.
 */
const enqueueScan = async (
  projectId: string,
  trigger: DepsScanTrigger,
  userId: string,
  queueIfActive = true,
): Promise<void> => {
  if (!isRealtimeConfigured()) {
    throw new RealtimeUnavailableError(
      "Background jobs are not configured (REDIS_URL is not set).",
    );
  }
  await withRedisTimeout(
    enqueueDeduplicated({
      queue: getDepsScanQueue(),
      name: DEPS_JOB_NAMES.scan,
      data: { projectId, trigger, requestedByUserId: userId },
      deduplicationId: depsScanJobId(projectId),
      priority: DEPS_SCAN_PRIORITY[trigger],
      updateExistingData: true,
      queueIfActive,
    }),
  );
};

/** Best-effort re-check (ignore rules / policy changed): `true` when queued; the project shows "Re-checking…". */
const queueRecheck = async (
  projectId: string,
  userId: string,
  caller: string,
  previousStatus?: DepsScanStatus,
): Promise<boolean> => {
  let markedQueued = false;
  try {
    if (previousStatus !== "SCANNING") {
      const { count } = await prisma.dependencyProject.updateMany({
        where: { id: projectId, userId, scanStatus: { not: "SCANNING" } },
        data: { scanStatus: "QUEUED" },
      });
      markedQueued = count > 0;
    }
    await enqueueScan(projectId, "manual", userId);
    return true;
  } catch (error) {
    if (markedQueued) {
      await prisma.dependencyProject
        .updateMany({
          where: { id: projectId, userId, scanStatus: "QUEUED" },
          data: { scanStatus: previousStatus ?? "IDLE" },
        })
        .catch(() => {});
    }
    after(() => {
      console.warn(
        "[%s] could not queue a re-check of %s",
        caller,
        projectId,
        error instanceof Error ? error.message : error,
      );
    });
    return false;
  }
};

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Another project owns the PRs of this GitHub repository (one PR owner per repo, instance-wide). */
class PrOwnerConflictError extends Error {
  constructor(ownerName: string) {
    super(
      `Pull requests for this repository are already managed by ${ownerName} in RepoPulse. You can still use “Notify only”.`,
    );
    this.name = "PrOwnerConflictError";
  }
}

/**
 * Claims `DependencyPrOwner` for `projectId` inside the transaction. Throws {@link PrOwnerConflictError}
 * when another project already owns the repository.
 */
const claimPrOwnership = async (
  tx: Prisma.TransactionClient,
  projectId: string,
  githubRepoId: number | bigint,
): Promise<void> => {
  const repoId = BigInt(githubRepoId);
  const owner = await tx.dependencyPrOwner.findUnique({
    where: { githubRepoId: repoId },
    select: {
      projectId: true,
      project: { select: { user: { select: { githubLogin: true, name: true } } } },
    },
  });
  if (owner) {
    if (owner.projectId !== projectId) {
      throw new PrOwnerConflictError(userDisplayName(owner.project.user));
    }
    return;
  }
  try {
    await tx.dependencyPrOwner.create({ data: { githubRepoId: repoId, projectId } });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const concurrentOwner = await prisma.dependencyPrOwner
        .findUnique({
          where: { githubRepoId: repoId },
          select: {
            project: { select: { user: { select: { githubLogin: true, name: true } } } },
          },
        })
        .catch(() => null);
      throw new PrOwnerConflictError(
        concurrentOwner ? userDisplayName(concurrentOwner.project.user) : "another RepoPulse user",
      );
    }
    throw error;
  }
};

const lockAndReadIgnoreRules = async (
  tx: Prisma.TransactionClient,
  projectId: string,
  userId: string,
): Promise<{ ignoreRules: Prisma.JsonValue; scanStatus?: DepsScanStatus } | null> => {
  const rows = await tx.$queryRaw<{ ignoreRules: Prisma.JsonValue; scanStatus?: DepsScanStatus }[]>`
    SELECT "ignoreRules", "scanStatus"
    FROM "DependencyProject"
    WHERE "id" = ${projectId} AND "userId" = ${userId}
    FOR UPDATE
  `;
  return rows[0] ?? null;
};

const lockAndReadAllowBreakingRules = async (
  tx: Prisma.TransactionClient,
  projectId: string,
  userId: string,
): Promise<{ allowBreakingRules: Prisma.JsonValue; scanStatus?: DepsScanStatus } | null> => {
  const rows = await tx.$queryRaw<
    { allowBreakingRules: Prisma.JsonValue; scanStatus?: DepsScanStatus }[]
  >`
    SELECT "allowBreakingRules", "scanStatus"
    FROM "DependencyProject"
    WHERE "id" = ${projectId} AND "userId" = ${userId}
    FOR UPDATE
  `;
  return rows[0] ?? null;
};

/** Range syntaxes an ignore rule's `versions` is tried in, for a row of this ecosystem / manager. */
const rangeSyntaxes = (
  ecosystem: DependencyEcosystem,
  packageManager: PackageManager,
): RangeSyntax[] => {
  if (ecosystem === "NPM") {
    return ["npm"];
  }
  if (ecosystem === "DOCKER") {
    return ["docker"];
  }
  if (ecosystem === "GITHUB_ACTIONS") {
    return ["github-actions"];
  }
  return packageManager === "POETRY" ? ["poetry", "pep440"] : ["pep440", "poetry"];
};

const versionInRange = (
  ecosystem: DependencyEcosystem,
  packageManager: PackageManager,
  version: string,
  range: string,
): boolean =>
  rangeSyntaxes(ecosystem, packageManager).some((syntax) => {
    try {
      return isValidRange(syntax, range) && satisfiesRange(syntax, version, range);
    } catch {
      return false;
    }
  });

interface StoredRow {
  id: string;
  ecosystem?: DependencyEcosystem | null;
  name: string;
  targetVersion: string | null;
  latestVersion: string | null;
  manifest: { ecosystem: DependencyEcosystem; packageManager: PackageManager };
}

/**
 * Does a (new) ignore rule cover a stored row? Without `versions`, every row whose name matches. With
 * `versions`, only when the version the row is about (its target, else its latest version) is in range.
 */
const ruleCoversRow = (rule: IgnoreRuleValue, row: StoredRow): boolean => {
  const ecosystem = row.ecosystem ?? row.manifest.ecosystem;
  if (!ignorePatternMatches(rule.name, row.name, ecosystem)) {
    return false;
  }
  if (rule.versions === undefined || rule.versions === "") {
    return true;
  }
  const version = row.targetVersion ?? row.latestVersion;
  return (
    version !== null &&
    versionInRange(ecosystem, row.manifest.packageManager, version, rule.versions)
  );
};

/**
 * Applies new ignore rules to the stored rows right away, without registry calls: covered rows become
 * `IGNORED` with no target, so the table and the sidebar count update at once. Returns how many changed.
 */
const applyIgnoreRules = async (
  tx: Prisma.TransactionClient,
  projectId: string,
  rules: readonly IgnoreRuleValue[],
): Promise<number> => {
  if (rules.length === 0) {
    return 0;
  }
  const rows = await tx.dependencyUpdate.findMany({
    where: { projectId, status: { notIn: ["IGNORED", "UNSUPPORTED_SOURCE"] } },
    select: {
      id: true,
      ecosystem: true,
      name: true,
      targetVersion: true,
      latestVersion: true,
      manifest: { select: { ecosystem: true, packageManager: true } },
    },
  });
  const ids = rows
    .filter((row) => rules.some((rule) => ruleCoversRow(rule, row)))
    .map((row) => row.id);
  if (ids.length === 0) {
    return 0;
  }
  const { count } = await tx.dependencyUpdate.updateMany({
    where: { projectId, id: { in: ids } },
    data: { status: "IGNORED", targetVersion: null },
  });
  return count;
};

const revalidateDependencies = (): void => {
  // The list, the project page, the repository card and the sidebar badge.
  revalidatePath("/", "layout");
};

const toDependencyActionError = (error: unknown, action: string): ActionResult<never> => {
  if (error instanceof PrOwnerConflictError) {
    return fail("CONFLICT", error.message);
  }
  if (error instanceof RealtimeUnavailableError) {
    return fail("UNAVAILABLE", error.message);
  }
  return toActionError(error, action);
};

// ---------------------------------------------------------------------------
// addDependencyProjectsAction
// ---------------------------------------------------------------------------

export interface AddDependencyProjectsResult {
  added: { projectId: string; fullName: string }[];
  /** Already projects of the user: reported, not duplicated. */
  existing: { projectId: string; fullName: string }[];
  /** Repositories that could not be added (not found, private without the App, …). */
  failed: { source: string; message: string }[];
  /** The first scans were queued (else the scheduler picks the projects up). */
  scansQueued: boolean;
}

interface RepoRefInput {
  label: string;
  owner: string;
  name: string;
}

interface FetchedRepo {
  githubRepoId: number;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  matchedAppId?: number | null;
}

type FetchOutcome = { ok: true; repo: FetchedRepo } | { ok: false; message: string };

interface RepoData {
  id: number;
  name: string;
  full_name: string;
  default_branch: string;
  private: boolean;
  owner: { login: string };
}

const toFetchedRepo = (data: RepoData): FetchedRepo => ({
  githubRepoId: data.id,
  owner: data.owner.login,
  name: data.name,
  fullName: data.full_name,
  defaultBranch: data.default_branch,
  isPrivate: data.private,
});

const GITHUB_FETCH_TIMEOUT_MS = 10_000;
const timedFetch: typeof globalThis.fetch = async (input, init) =>
  await globalThis.fetch(input, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  });

const repoNotFoundMessage = (owner: string, name: string): string =>
  `${owner}/${name} was not found. For a private repository, install the RepoPulse GitHub App on it first.`;

/**
 * Reads the repository with the user's token. The sign-in token can't read private repositories, so a
 * 404 falls back to the GitHub App: when it is installed on the repository, a metadata-only
 * installation token narrowed to it reads the repository. Rate limits are re-thrown (→ `RATE_LIMITED`).
 */
const fetchRepository = async (
  ref: RepoRefInput,
  userToken: string | undefined,
): Promise<FetchOutcome> => {
  const notFound = repoNotFoundMessage(ref.owner, ref.name);
  try {
    const octokit = createOctokit({ accessToken: userToken, fetch: timedFetch });
    const { data } = await octokit.rest.repos.get({ owner: ref.owner, repo: ref.name });
    return { ok: true, repo: toFetchedRepo(data) };
  } catch (error) {
    const rateLimited = toRateLimitError(error);
    if (rateLimited) {
      throw rateLimited;
    }
    if (!isGitHubHttpError(error) || (error.status !== 404 && error.status !== 403)) {
      after(() => {
        console.warn(
          "[addDependencyProjectsAction] could not read %s/%s",
          ref.owner,
          ref.name,
          error instanceof Error ? error.message : error,
        );
      });
      return {
        ok: false,
        message: `GitHub did not answer for ${ref.owner}/${ref.name}. Try again.`,
      };
    }
  }
  const credentials = await loadAllAppCredentials();
  if (credentials.state !== "ok") {
    return { ok: false, message: notFound };
  }
  const orderedApps = orderApps(credentials.apps, ref.owner);
  for (const app of orderedApps) {
    try {
      const appOctokit = createAppOctokit(app.auth, { fetch: timedFetch });
      const installation = await getRepoInstallation(app.auth, ref.owner, ref.name, {
        octokit: appOctokit,
      });
      if (!installation) {
        continue;
      }
      const token = await appOctokit.request(
        "POST /app/installations/{installation_id}/access_tokens",
        {
          installation_id: installation.installationId,
          repositories: [ref.name],
          permissions: { metadata: "read" },
        },
      );
      const octokit = createOctokit({ accessToken: token.data.token, fetch: timedFetch });
      const { data } = await octokit.rest.repos.get({ owner: ref.owner, repo: ref.name });
      return { ok: true, repo: { ...toFetchedRepo(data), matchedAppId: app.auth.appId } };
    } catch (error) {
      const rateLimited = toRateLimitError(error);
      if (rateLimited) {
        throw rateLimited;
      }
      if (
        error instanceof GitHubAppAuthError ||
        error instanceof GitHubAppInstallationError ||
        (isGitHubHttpError(error) && (error.status === 404 || error.status === 403))
      ) {
        continue;
      }
      after(() => {
        console.warn(
          "[addDependencyProjectsAction] App read of %s/%s failed",
          ref.owner,
          ref.name,
          error instanceof Error ? error.message : error,
        );
      });
      return { ok: false, message: notFound };
    }
  }
  return { ok: false, message: notFound };
};

type CurrentUser = Awaited<ReturnType<typeof getCurrentUserOrThrow>>;

const resolveProjectRefs = async (
  sources: AddDependencyProjectsInput["sources"],
  userId: string,
): Promise<ActionResult<RepoRefInput[]>> => {
  // Subscriptions must be the user's own.
  const subscriptionIds = [
    ...new Set(sources.flatMap((s) => ("subscriptionId" in s ? [s.subscriptionId] : []))),
  ];
  const subscriptions =
    subscriptionIds.length > 0
      ? await prisma.userSubscription.findMany({
          where: { id: { in: subscriptionIds }, userId },
          select: { id: true, repository: { select: { owner: true, name: true, fullName: true } } },
        })
      : [];
  if (subscriptions.length !== subscriptionIds.length) {
    return fail("NOT_FOUND", "Subscription not found.");
  }
  const bySubscription = new Map(subscriptions.map((s) => [s.id, s.repository]));

  const refs: RepoRefInput[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    let ref: RepoRefInput;
    if ("subscriptionId" in source) {
      const repo = bySubscription.get(source.subscriptionId);
      if (repo === undefined) {
        return fail("NOT_FOUND", "Subscription not found.");
      }
      ref = { label: repo.fullName, owner: repo.owner, name: repo.name };
    } else {
      const { owner, name } = parseRepoInput(source.repoUrlOrSlug);
      ref = { label: `${owner}/${name}`, owner, name };
    }
    const key = `${ref.owner}/${ref.name}`.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(ref);
    }
  }
  return ok(refs);
};

const fetchAndAuthorizeRepos = async (
  refs: readonly RepoRefInput[],
  user: CurrentUser,
  token: string | undefined,
): Promise<{ fetched: FetchedRepo[]; failed: AddDependencyProjectsResult["failed"] }> => {
  const resolved = await Promise.all(
    refs.map(async (ref) => {
      const outcome = await fetchRepository(ref, token);
      if (!outcome.ok) {
        return { ok: false as const, failure: { source: ref.label, message: outcome.message } };
      }
      if (outcome.repo.isPrivate) {
        const access = await checkRepoAccess(user, outcome.repo, "read", outcome.repo.matchedAppId);
        if (!access.ok) {
          return {
            ok: false as const,
            failure: {
              source: ref.label,
              message:
                access.code === "FORBIDDEN" || access.code === "CONFLICT"
                  ? repoNotFoundMessage(ref.owner, ref.name)
                  : access.message,
            },
          };
        }
        return { ok: true as const, repo: { ...outcome.repo, matchedAppId: access.appId } };
      }
      return { ok: true as const, repo: outcome.repo };
    }),
  );

  const failed: AddDependencyProjectsResult["failed"] = [];
  const fetched: FetchedRepo[] = [];
  const seenFetchedIds = new Set<number>();
  for (const entry of resolved) {
    if (!entry.ok) {
      failed.push(entry.failure);
    } else if (!seenFetchedIds.has(entry.repo.githubRepoId)) {
      seenFetchedIds.add(entry.repo.githubRepoId);
      fetched.push(entry.repo);
    }
  }
  return { fetched, failed };
};

const queueInitialScans = async (
  added: readonly { projectId: string }[],
  userId: string,
): Promise<boolean> => {
  let scansQueued = added.length > 0;
  const queueFailures: string[] = [];
  await Promise.all(
    added.map(async (project) => {
      try {
        await enqueueScan(project.projectId, "add", userId);
      } catch (error) {
        scansQueued = false;
        after(() => {
          console.warn(
            "[addDependencyProjectsAction] could not queue the first scan of %s",
            project.projectId,
            error instanceof Error ? error.message : error,
          );
        });
        queueFailures.push(project.projectId);
      }
    }),
  );
  if (queueFailures.length > 0) {
    // `nextScanAt = now`: the scheduler picks it up on its next run.
    await prisma.dependencyProject.updateMany({
      where: { id: { in: queueFailures }, userId, scanStatus: "QUEUED" },
      data: { scanStatus: "IDLE" },
    });
  }
  return scansQueued;
};

/**
 * Adds repositories as dependency projects (1–20 sources: the user's subscriptions or any
 * `owner/name` / URL). Repositories are read from GitHub before the transaction. A private repository
 * needs the GitHub App installed and the user's read permission. Pull request modes are offered for a
 * single repository and claim the PR ownership. The first scans are queued right away (`trigger: "add"`).
 */
export const addDependencyProjectsAction = async (
  input: AddDependencyProjectsInput,
): Promise<ActionResult<AddDependencyProjectsResult>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = addDependencyProjectsInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { sources, updateMode, notifyOnFirstScan } = parsed.data;
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }
    if (updateMode !== "NOTIFY" && sources.length > 1) {
      return fail(
        "INVALID_INPUT",
        "Pull request modes can be chosen when adding one repository. Add several with “Notify only”.",
      );
    }

    const refsResult = await resolveProjectRefs(sources, user.id);
    if (!refsResult.ok) {
      return refsResult;
    }

    // GitHub before the transaction, so no DB connection is held during network I/O.
    const token = await loadGitHubToken(user, "addDependencyProjectsAction");
    const { fetched, failed } = await fetchAndAuthorizeRepos(refsResult.data, user, token);

    const [singleFetched] = fetched;
    if (updateMode !== "NOTIFY" && fetched.length === 1 && singleFetched !== undefined) {
      const access = await checkRepoAccess(
        user,
        singleFetched,
        "write",
        singleFetched.matchedAppId,
      );
      if (!access.ok) {
        return fail(access.code, access.message);
      }
      singleFetched.matchedAppId = access.appId;
    }

    const githubRepoIds = fetched.map((repo) => BigInt(repo.githubRepoId));
    let existingProjects: { id: string; fullName: string; githubRepoId: bigint }[] = [];
    let added: AddDependencyProjectsResult["added"] = [];

    if (fetched.length > 0) {
      const defaultScanIntervalHours = await getDepsDefaultScanIntervalHours();
      const now = new Date();
      const result = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
        const lockedExisting = await tx.dependencyProject.findMany({
          where: { userId: user.id, githubRepoId: { in: githubRepoIds } },
          select: { id: true, fullName: true, githubRepoId: true },
        });
        const existingIds = new Set(lockedExisting.map((p) => Number(p.githubRepoId)));
        const toCreate = fetched.filter((repo) => !existingIds.has(repo.githubRepoId));
        if (toCreate.length === 0) {
          return {
            existingProjects: lockedExisting,
            created: [] as AddDependencyProjectsResult["added"],
          };
        }

        const repositories = await tx.repository.findMany({
          where: { githubRepoId: { in: toCreate.map((repo) => BigInt(repo.githubRepoId)) } },
          select: { id: true, githubRepoId: true },
        });
        const repositoryIdByGithubId = new Map(
          repositories.map((r) => [Number(r.githubRepoId), r.id]),
        );

        const createdProjects = await tx.dependencyProject.createManyAndReturn({
          data: toCreate.map((repo) => ({
            userId: user.id,
            githubRepoId: BigInt(repo.githubRepoId),
            owner: repo.owner,
            name: repo.name,
            fullName: repo.fullName,
            defaultBranch: repo.defaultBranch,
            isPrivate: repo.isPrivate,
            repositoryId: repositoryIdByGithubId.get(repo.githubRepoId) ?? null,
            ...(repo.matchedAppId !== undefined && repo.matchedAppId !== null
              ? { githubAppId: repo.matchedAppId }
              : {}),
            updateMode,
            scanIntervalHours: defaultScanIntervalHours,
            notifyOnFirstScan,
            scanStatus: "QUEUED",
            nextScanAt: now,
          })),
          select: { id: true, fullName: true, githubRepoId: true },
        });
        const [singleCreated] = createdProjects;
        if (updateMode !== "NOTIFY" && singleCreated !== undefined) {
          await claimPrOwnership(tx, singleCreated.id, singleCreated.githubRepoId);
        }
        const created: AddDependencyProjectsResult["added"] = createdProjects.map((project) => ({
          projectId: project.id,
          fullName: project.fullName,
        }));
        return { existingProjects: lockedExisting, created };
      });
      existingProjects = result.existingProjects;
      added = result.created;
    }

    // After the commit, so the worker never runs against a project that is not there yet.
    const scansQueued = await queueInitialScans(added, user.id);

    if (added.length > 0) {
      revalidateDependencies();
    }
    return ok({
      added,
      existing: existingProjects.map((p) => ({ projectId: p.id, fullName: p.fullName })),
      failed,
      scansQueued,
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return fail("CONFLICT", "This repository was just added. Reload the page.");
    }
    return toDependencyActionError(error, "addDependencyProjectsAction");
  }
};

// ---------------------------------------------------------------------------
// removeDependencyProjectAction
// ---------------------------------------------------------------------------

/**
 * Removes a project with its manifests, updates and PR records. The PR ownership is released by the
 * cascade; open pull requests stay on GitHub.
 */
export const removeDependencyProjectAction = async (input: {
  projectId: string;
}): Promise<ActionResult<{ projectId: string }>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = projectIdInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }
    const { count } = await prisma.dependencyProject.deleteMany({
      where: { id: parsed.data.projectId, userId: user.id },
    });
    if (count === 0) {
      return fail("NOT_FOUND", "Project not found.");
    }
    revalidateDependencies();
    return ok({ projectId: parsed.data.projectId });
  } catch (error) {
    return toDependencyActionError(error, "removeDependencyProjectAction");
  }
};

// ---------------------------------------------------------------------------
// updateDependencyProjectSettingsAction
// ---------------------------------------------------------------------------

export interface DependencySettingsResult {
  projectId: string;
  updateMode: DepsUpdateMode;
  ignoreRules: IgnoreRuleValue[];
  manifestPaths: string[];
  /** Rows covered by newly added ignore rules (now `IGNORED`). */
  ignored: number;
  /** A re-check was queued because the policy changed (the table updates when it finishes). */
  rescanQueued: boolean;
}

const sameStrings = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const parseIgnoreRulesInput = (
  rawRules: DependencySettingsInput["ignoreRules"],
): ActionResult<IgnoreRuleValue[] | undefined> => {
  if (rawRules === undefined) {
    return ok(undefined);
  }
  const rules = ignoreRulesSchema.safeParse(rawRules);
  if (!rules.success) {
    return invalidInput(rules.error);
  }
  const deduped: IgnoreRuleValue[] = [];
  for (const rule of rules.data) {
    if (!deduped.some((r) => sameIgnoreRule(r, rule))) {
      const hasVersions = rule.versions !== undefined && rule.versions !== "";
      deduped.push(
        hasVersions ? { name: rule.name, versions: rule.versions } : { name: rule.name },
      );
    }
  }
  return ok(deduped);
};

const parseManifestPathsInput = (
  rawPaths: DependencySettingsInput["manifestPaths"],
): ActionResult<string[] | undefined> => {
  if (rawPaths === undefined) {
    return ok(undefined);
  }
  const manifestPaths: string[] = [];
  const seenPaths = new Set<string>();
  for (const raw of rawPaths) {
    if (raw.trim() === "") {
      continue;
    }
    const path = normalizeWatchedPath(raw);
    if (path === null || path === "") {
      return fail(
        "INVALID_INPUT",
        `"${raw.slice(0, 60)}" is not a valid path. Use a path relative to the repository root.`,
      );
    }
    if (!seenPaths.has(path)) {
      seenPaths.add(path);
      manifestPaths.push(path);
    }
  }
  return ok(manifestPaths);
};

type SettingsFields = Omit<DependencySettingsInput, "projectId" | "ignoreRules" | "manifestPaths">;

const hasPolicyChanged = (
  fields: SettingsFields,
  project: {
    maxUpdateLevel: DependencySettingsInput["maxUpdateLevel"];
    includePrereleases: boolean;
    minReleaseAgeDays: number;
    rangeStrategy: DependencySettingsInput["rangeStrategy"];
    manifestPaths: string[];
  },
  manifestPaths: readonly string[] | undefined,
  addedRules: readonly IgnoreRuleValue[],
  removedRules: readonly IgnoreRuleValue[],
): boolean => {
  const comparisons: [unknown, unknown][] = [
    [fields.maxUpdateLevel, project.maxUpdateLevel],
    [fields.includePrereleases, project.includePrereleases],
    [fields.minReleaseAgeDays, project.minReleaseAgeDays],
    [fields.rangeStrategy, project.rangeStrategy],
  ];
  if (comparisons.some(([next, current]) => next !== undefined && next !== current)) {
    return true;
  }
  if (manifestPaths !== undefined && !sameStrings(manifestPaths, project.manifestPaths)) {
    return true;
  }
  return (
    removedRules.length > 0 ||
    addedRules.some((rule) => rule.versions !== undefined && rule.versions !== "")
  );
};

const assignIfDefined = <K extends keyof Prisma.DependencyProjectUncheckedUpdateInput>(
  target: Prisma.DependencyProjectUncheckedUpdateInput,
  key: K,
  value: Prisma.DependencyProjectUncheckedUpdateInput[K] | undefined,
): void => {
  if (value !== undefined) {
    target[key] = value;
  }
};

const buildProjectUpdateData = (
  fields: SettingsFields,
  ignoreRules: IgnoreRuleValue[] | undefined,
  manifestPaths: string[] | undefined,
  lastScannedAt: Date | null,
  githubAppIdUpdate?: number | null,
): Prisma.DependencyProjectUncheckedUpdateInput => {
  const data: Prisma.DependencyProjectUncheckedUpdateInput = {};
  assignIfDefined(data, "githubAppId", githubAppIdUpdate);
  assignIfDefined(data, "updateMode", fields.updateMode);
  assignIfDefined(data, "maxUpdateLevel", fields.maxUpdateLevel);
  assignIfDefined(data, "includePrereleases", fields.includePrereleases);
  assignIfDefined(data, "minReleaseAgeDays", fields.minReleaseAgeDays);
  assignIfDefined(data, "groupMode", fields.groupMode);
  assignIfDefined(data, "rangeStrategy", fields.rangeStrategy);
  assignIfDefined(data, "maxOpenPrs", fields.maxOpenPrs);
  assignIfDefined(data, "scanIntervalHours", fields.scanIntervalHours);
  assignIfDefined(data, "notificationLevel", fields.notificationLevel);
  assignIfDefined(data, "commitPrefix", fields.commitPrefix);
  assignIfDefined(data, "ignoreRules", ignoreRules);
  assignIfDefined(data, "manifestPaths", manifestPaths);
  if (fields.scanIntervalHours !== undefined) {
    data.nextScanAt = new Date(
      (lastScannedAt ?? new Date()).getTime() + fields.scanIntervalHours * 60 * 60 * 1000,
    );
  }
  return data;
};

/**
 * Saves the project settings; only the fields sent change. Switching to a PR mode checks the App
 * installation and the user's write permission, then claims `DependencyPrOwner` in the transaction
 * (`CONFLICT` naming the owner when another project has it). Switching to `NOTIFY` releases it.
 * New ignore rules apply to stored rows at once; policy changes (and removed rules) queue a re-check.
 */
export const updateDependencyProjectSettingsAction = async (
  input: DependencySettingsInput,
): Promise<ActionResult<DependencySettingsResult>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = dependencySettingsInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { projectId, ignoreRules: rawRules, manifestPaths: rawPaths, ...fields } = parsed.data;
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }

    const parsedRules = parseIgnoreRulesInput(rawRules);
    if (!parsedRules.ok) {
      return parsedRules;
    }
    const parsedPaths = parseManifestPathsInput(rawPaths);
    if (!parsedPaths.ok) {
      return parsedPaths;
    }
    const ignoreRules = parsedRules.data;
    const manifestPaths = parsedPaths.data;

    const project = await prisma.dependencyProject.findFirst({
      where: { id: projectId, userId: user.id },
      select: {
        id: true,
        owner: true,
        name: true,
        githubRepoId: true,
        githubAppId: true,
        prOwnership: { select: { projectId: true } },
      },
    });
    if (!project) {
      return fail("NOT_FOUND", "Project not found.");
    }

    if (fields.githubAppId !== undefined && fields.githubAppId !== null) {
      const selectedApp = await prisma.gitHubApp.findUnique({
        where: { appId: fields.githubAppId },
        select: { appId: true },
      });
      if (!selectedApp) {
        return fail("NOT_FOUND", "Selected GitHub App was not found.");
      }
    }

    const preferredAppId =
      fields.githubAppId !== undefined ? fields.githubAppId : project.githubAppId;
    let matchedAppId: number | undefined;
    let writeAccessChecked = false;
    if (
      (fields.updateMode === "MANUAL_PR" || fields.updateMode === "AUTO_PR") &&
      !project.prOwnership
    ) {
      const access = await checkRepoAccess(
        user,
        { ...project, githubRepoId: Number(project.githubRepoId) },
        "write",
        preferredAppId,
      );
      if (!access.ok) {
        return fail(access.code, access.message);
      }
      writeAccessChecked = true;
      if (fields.githubAppId === undefined) {
        matchedAppId = access.appId;
      }
    }

    interface LockedDependencyProject {
      updateMode: DepsUpdateMode;
      maxUpdateLevel: DependencySettingsInput["maxUpdateLevel"];
      includePrereleases: boolean;
      minReleaseAgeDays: number;
      groupMode: DependencySettingsInput["groupMode"];
      rangeStrategy: DependencySettingsInput["rangeStrategy"];
      manifestPaths: string[];
      lastScannedAt: Date | null;
      ignoreRules: Prisma.JsonValue;
      scanStatus: DepsScanStatus;
    }

    const txResult = await prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<LockedDependencyProject[]>`
        SELECT
          "updateMode",
          "maxUpdateLevel",
          "includePrereleases",
          "minReleaseAgeDays",
          "groupMode",
          "rangeStrategy",
          "manifestPaths",
          "lastScannedAt",
          "ignoreRules",
          "scanStatus"
        FROM "DependencyProject"
        WHERE "id" = ${project.id} AND "userId" = ${user.id}
        FOR UPDATE
      `;
      const locked = lockedRows[0];
      if (!locked) {
        return { status: "not_found" as const };
      }

      if (
        (fields.updateMode === "MANUAL_PR" || fields.updateMode === "AUTO_PR") &&
        !writeAccessChecked
      ) {
        const currentOwner = await tx.dependencyPrOwner.findUnique({
          where: { githubRepoId: project.githubRepoId },
          select: { projectId: true },
        });
        if (currentOwner?.projectId !== project.id) {
          return { status: "ownership_changed" as const };
        }
      }

      const storedRules = readIgnoreRules(locked.ignoreRules);
      const addedRules =
        ignoreRules?.filter((rule) => !storedRules.some((r) => sameIgnoreRule(r, rule))) ?? [];
      const removedRules = ignoreRules
        ? storedRules.filter((rule) => !ignoreRules.some((r) => sameIgnoreRule(r, rule)))
        : [];
      const policyChanged = hasPolicyChanged(
        fields,
        locked,
        manifestPaths,
        addedRules,
        removedRules,
      );

      if (fields.updateMode !== undefined) {
        await (fields.updateMode === "NOTIFY"
          ? tx.dependencyPrOwner.deleteMany({ where: { projectId: project.id } })
          : claimPrOwnership(tx, project.id, project.githubRepoId));
      }
      await tx.dependencyProject.update({
        where: { id: project.id },
        data: buildProjectUpdateData(
          fields,
          ignoreRules,
          manifestPaths,
          locked.lastScannedAt,
          fields.githubAppId !== undefined ? fields.githubAppId : matchedAppId,
        ),
      });
      const ignored = await applyIgnoreRules(tx, project.id, addedRules);
      return {
        status: "updated" as const,
        ignored,
        storedRules,
        policyChanged,
        updateMode: fields.updateMode ?? locked.updateMode,
        manifestPaths: manifestPaths ?? locked.manifestPaths,
        scanStatus: locked.scanStatus,
      };
    });
    if (txResult.status === "not_found") {
      return fail("NOT_FOUND", "Project not found.");
    }
    if (txResult.status === "ownership_changed") {
      return fail(
        "CONFLICT",
        "Pull request ownership changed while saving settings. Reload the page and try again.",
      );
    }

    const rescanQueued = txResult.policyChanged
      ? await queueRecheck(
          project.id,
          user.id,
          "updateDependencyProjectSettingsAction",
          txResult.scanStatus,
        )
      : false;
    revalidateDependencies();
    return ok({
      projectId: project.id,
      updateMode: txResult.updateMode,
      ignoreRules: ignoreRules ?? txResult.storedRules,
      manifestPaths: txResult.manifestPaths,
      ignored: txResult.ignored,
      rescanQueued,
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return fail(
        "CONFLICT",
        "Pull requests for this repository were just claimed by another project. Reload the page.",
      );
    }
    return toDependencyActionError(error, "updateDependencyProjectSettingsAction");
  }
};

// ---------------------------------------------------------------------------
// triggerDependencyScanAction
// ---------------------------------------------------------------------------

export type DependencyScanResult =
  | { status: "QUEUED"; fullName: string }
  | { status: "COOLDOWN"; fullName: string; retryAfterSeconds: number };

/** "Check now": a priority scan, at most once every 5 minutes per project (on `lastScannedAt`). */
export const triggerDependencyScanAction = async (input: {
  projectId: string;
}): Promise<ActionResult<DependencyScanResult>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = projectIdInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const project = await prisma.dependencyProject.findFirst({
      where: { id: parsed.data.projectId, userId: user.id },
      select: { id: true, fullName: true, lastScannedAt: true, scanStatus: true },
    });
    if (!project) {
      return fail("NOT_FOUND", "Project not found.");
    }
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }
    if (project.scanStatus === "QUEUED" || project.scanStatus === "SCANNING") {
      return fail("CONFLICT", "A dependency check is already queued or running for this project.");
    }

    const elapsed = project.lastScannedAt ? Date.now() - project.lastScannedAt.getTime() : Infinity;
    if (elapsed < SCAN_COOLDOWN_MS) {
      return ok({
        status: "COOLDOWN",
        fullName: project.fullName,
        retryAfterSeconds: Math.max(1, Math.ceil((SCAN_COOLDOWN_MS - elapsed) / 1000)),
      });
    }

    const { count } = await prisma.dependencyProject.updateMany({
      where: { id: project.id, userId: user.id, scanStatus: { notIn: ["QUEUED", "SCANNING"] } },
      data: { scanStatus: "QUEUED" },
    });
    if (count === 0) {
      return fail("CONFLICT", "A dependency check is already queued or running for this project.");
    }
    try {
      await enqueueScan(project.id, "manual", user.id, false);
    } catch (error) {
      await prisma.dependencyProject
        .updateMany({
          where: { id: project.id, userId: user.id, scanStatus: "QUEUED" },
          data: { scanStatus: project.scanStatus },
        })
        .catch(() => {});
      throw error;
    }
    revalidateDependencies();
    return ok({ status: "QUEUED", fullName: project.fullName });
  } catch (error) {
    return toDependencyActionError(error, "triggerDependencyScanAction");
  }
};

// ---------------------------------------------------------------------------
// createDependencyPullRequestAction & createProjectDependencyPullRequestsAction
// ---------------------------------------------------------------------------

export interface CreateProjectPullRequestsResult {
  status: "QUEUED";
  groupKeys: string[];
}

const enqueueUpdateGroup = async (
  queue: DepsUpdateQueue,
  projectId: string,
  groupKey: string,
): Promise<void> => {
  await enqueueDeduplicated({
    queue,
    name: DEPS_JOB_NAMES.update,
    data: { projectId, groupKey, trigger: "manual" },
    deduplicationId: depsUpdateJobId(projectId, groupKey),
    priority: DEPS_UPDATE_PRIORITY.manual,
    updateExistingData: true,
    queueIfActive: false,
  });
};

const loadPrOwnedProject = async (userId: string, projectId: string) => {
  const project = await prisma.dependencyProject.findFirst({
    where: { id: projectId, userId },
    select: {
      id: true,
      owner: true,
      name: true,
      githubRepoId: true,
      githubAppId: true,
      updateMode: true,
      groupMode: true,
      maxOpenPrs: true,
      prOwnership: { select: { projectId: true } },
      pullRequests: { select: { groupKey: true, state: true } },
      updates: {
        where: { status: "OUTDATED" },
        select: {
          ecosystem: true,
          name: true,
          level: true,
          manifest: {
            select: { path: true, ecosystem: true, packageManager: true, lockfilePath: true },
          },
        },
      },
    },
  });
  if (!project) {
    return { ok: false as const, error: fail("NOT_FOUND", "Project not found.") };
  }
  if (!(await isDepsEnabled())) {
    return { ok: false as const, error: fail("UNAVAILABLE", DISABLED_MESSAGE) };
  }
  if (project.updateMode === "NOTIFY") {
    return {
      ok: false as const,
      error: fail(
        "CONFLICT",
        "This project only notifies. Choose a pull request mode in its settings first.",
      ),
    };
  }
  if (!project.prOwnership) {
    const owner = await prisma.dependencyPrOwner.findUnique({
      where: { githubRepoId: project.githubRepoId },
      select: { project: { select: { user: { select: { githubLogin: true, name: true } } } } },
    });
    return {
      ok: false as const,
      error: fail(
        "CONFLICT",
        owner
          ? new PrOwnerConflictError(userDisplayName(owner.project.user)).message
          : "This project doesn't manage pull requests for the repository. Save a pull request mode again in its settings.",
      ),
    };
  }

  const groups = groupUpdates(
    project.updates.map((u) => ({
      ecosystem: u.ecosystem ?? u.manifest.ecosystem,
      name: u.name,
      manifestPath: u.manifest.path,
      level: u.level,
      manifest: u.manifest,
    })),
    project.groupMode,
    project.maxOpenPrs,
  );
  const prByGroup = new Map(project.pullRequests.map((pr) => [pr.groupKey, pr]));
  return { ok: true as const, project, groups, prByGroup };
};

type PrOwnedGroup = Extract<
  Awaited<ReturnType<typeof loadPrOwnedProject>>,
  { ok: true }
>["groups"][number];

const groupDisabledMessage = (
  group: PrOwnedGroup,
  prState: string | undefined,
  maxOpenPrs: number,
  lockfileRegeneration: boolean,
): string | null => {
  if (prState === "EDITED") {
    return "Someone else pushed to this pull request, so RepoPulse no longer updates it.";
  }
  const hasOpenPr = prState === "OPEN";
  if (!hasOpenPr && !group.hasPrSlot) {
    return `All ${maxOpenPrs} pull request slots are taken. Merge or close one, or raise the limit.`;
  }
  const manifests = [...new Map(group.updates.map((u) => [u.manifest.path, u.manifest])).values()];
  const capability = groupCapability(
    manifests.map((m) => ({
      path: m.path,
      packageManager: m.packageManager,
      lockfilePath: m.lockfilePath,
    })),
    // The worker refuses lockfile groups while the sandbox is unreachable: say so now instead of queueing.
    { lockfileRegeneration },
  );
  if (!capability.canCreatePr) {
    return capability.reason ?? "This group can't get a pull request.";
  }
  return null;
};

/**
 * "Create PR" / "Update PR" for one planned group. Re-checks everything the button showed: the mode
 * is not `NOTIFY`, this project owns the repository's PRs, the group exists and has a slot, its
 * manifests support update PRs, the App is installed and the user has write permission. Then
 * enqueues `deps-update` (priority 1); the outcome arrives as `DEPS_PULL_REQUEST_UPDATED`.
 */
export const createDependencyPullRequestAction = async (input: {
  projectId: string;
  groupKey: string;
}): Promise<ActionResult<{ status: "QUEUED"; groupKey: string }>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = createPullRequestInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { projectId, groupKey } = parsed.data;
    if (!isValidGroupKey(groupKey)) {
      return fail("INVALID_INPUT", "Unknown pull request group.");
    }

    const loaded = await loadPrOwnedProject(user.id, projectId);
    if (!loaded.ok) {
      return loaded.error;
    }
    const { project, groups, prByGroup } = loaded;

    const group = groups.find((g) => g.groupKey === groupKey);
    if (!group) {
      return fail(
        "NOT_FOUND",
        "Nothing to update in this group any more. Check the project again.",
      );
    }
    const pr = prByGroup.get(groupKey);
    const disabled = groupDisabledMessage(
      group,
      pr?.state,
      project.maxOpenPrs,
      await readLockfileRegenerationAvailable(),
    );
    if (disabled !== null) {
      return fail("CONFLICT", disabled);
    }

    const access = await checkRepoAccess(
      user,
      { ...project, githubRepoId: Number(project.githubRepoId) },
      "write",
      project.githubAppId,
    );
    if (!access.ok) {
      return fail(access.code, access.message);
    }
    if (project.githubAppId !== access.appId) {
      try {
        await prisma.dependencyProject.update({
          where: { id: project.id },
          data: { githubAppId: access.appId },
          select: { id: true },
        });
      } catch {
        // Best-effort remembrance of matched App.
      }
    }

    if (!isRealtimeConfigured()) {
      throw new RealtimeUnavailableError(
        "Background jobs are not configured (REDIS_URL is not set).",
      );
    }
    const queue = getDepsUpdateQueue();
    await withRedisTimeout(enqueueUpdateGroup(queue, project.id, groupKey));
    return ok({ status: "QUEUED", groupKey });
  } catch (error) {
    return toDependencyActionError(error, "createDependencyPullRequestAction");
  }
};

/**
 * "Create PRs" / "Update PRs" for every eligible planned group of a project (from `/dependencies`
 * or the multi-group popover): enforces PR mode, PR ownership, per-group slot/capability/EDITED checks,
 * and a single collaborator `write` check before queueing `deps-update` at priority 1.
 */
export const createProjectDependencyPullRequestsAction = async (input: {
  projectId: string;
}): Promise<ActionResult<CreateProjectPullRequestsResult>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = projectIdInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }

    const loaded = await loadPrOwnedProject(user.id, parsed.data.projectId);
    if (!loaded.ok) {
      return loaded.error;
    }
    const { project, groups, prByGroup } = loaded;

    if (groups.length === 0) {
      return fail(
        "NOT_FOUND",
        "Nothing to update in this project any more. Check the project again.",
      );
    }

    const lockfileRegeneration = await readLockfileRegenerationAvailable();
    const eligible: string[] = [];
    let firstDisabledReason: string | null = null;
    for (const group of groups) {
      const disabled = groupDisabledMessage(
        group,
        prByGroup.get(group.groupKey)?.state,
        project.maxOpenPrs,
        lockfileRegeneration,
      );
      if (disabled !== null) {
        firstDisabledReason ??= disabled;
        continue;
      }
      eligible.push(group.groupKey);
    }

    if (eligible.length === 0) {
      return fail(
        "CONFLICT",
        firstDisabledReason ?? "No pull request group can be updated right now.",
      );
    }

    const access = await checkRepoAccess(
      user,
      { ...project, githubRepoId: Number(project.githubRepoId) },
      "write",
      project.githubAppId,
    );
    if (!access.ok) {
      return fail(access.code, access.message);
    }
    if (project.githubAppId !== access.appId) {
      try {
        await prisma.dependencyProject.update({
          where: { id: project.id },
          data: { githubAppId: access.appId },
          select: { id: true },
        });
      } catch {
        // Best-effort remembrance of matched App.
      }
    }

    if (!isRealtimeConfigured()) {
      throw new RealtimeUnavailableError(
        "Background jobs are not configured (REDIS_URL is not set).",
      );
    }
    const queue = getDepsUpdateQueue();
    await withRedisTimeout(
      Promise.all(
        eligible.map(async (groupKey) => {
          await enqueueUpdateGroup(queue, project.id, groupKey);
        }),
      ),
    );
    return ok({ status: "QUEUED", groupKeys: eligible });
  } catch (error) {
    return toDependencyActionError(error, "createProjectDependencyPullRequestsAction");
  }
};

// ---------------------------------------------------------------------------
// Ignore rules
// ---------------------------------------------------------------------------

export interface IgnoreRulesResult {
  ignoreRules: IgnoreRuleValue[];
  /** Rows that became `IGNORED`. */
  ignored: number;
  /** A re-check was queued (removed rules, version-range rules). */
  rescanQueued: boolean;
}

/**
 * "Ignore this version" / "Ignore dependency": adds an ignore rule and marks the stored rows it covers
 * `IGNORED` at once (no registry call). A version-range rule also queues a re-check, because an older
 * version outside the range may still be a valid target.
 */
export const ignoreDependencyAction = async (
  input: IgnoreDependencyInput,
): Promise<ActionResult<IgnoreRulesResult>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = ignoreDependencyInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }
    const ruleParsed = ignoreRuleSchema.safeParse({
      name: parsed.data.name,
      versions: parsed.data.versions,
    });
    if (!ruleParsed.success) {
      return invalidInput(ruleParsed.error);
    }
    const hasVersions = ruleParsed.data.versions !== undefined && ruleParsed.data.versions !== "";
    const rule: IgnoreRuleValue = hasVersions
      ? { name: ruleParsed.data.name, versions: ruleParsed.data.versions }
      : { name: ruleParsed.data.name };

    const txResult = await prisma.$transaction(async (tx) => {
      const locked = await lockAndReadIgnoreRules(tx, parsed.data.projectId, user.id);
      if (!locked) {
        return { status: "not_found" as const };
      }
      const rules = readIgnoreRules(locked.ignoreRules);
      if (rules.some((r) => sameIgnoreRule(r, rule))) {
        return { status: "duplicate" as const, rules };
      }
      if (rules.length >= MAX_IGNORE_RULES) {
        return { status: "limit" as const };
      }
      const next = [...rules, rule];
      await tx.dependencyProject.update({
        where: { id: parsed.data.projectId },
        data: { ignoreRules: next },
      });
      const ignored = await applyIgnoreRules(tx, parsed.data.projectId, [rule]);
      return { status: "updated" as const, next, ignored, scanStatus: locked.scanStatus };
    });
    if (txResult.status === "not_found") {
      return fail("NOT_FOUND", "Project not found.");
    }
    if (txResult.status === "duplicate") {
      return ok({ ignoreRules: txResult.rules, ignored: 0, rescanQueued: false });
    }
    if (txResult.status === "limit") {
      return fail("INVALID_INPUT", `A project can have at most ${MAX_IGNORE_RULES} ignore rules.`);
    }
    const rescanQueued =
      rule.versions !== undefined && rule.versions !== ""
        ? await queueRecheck(
            parsed.data.projectId,
            user.id,
            "ignoreDependencyAction",
            txResult.scanStatus,
          )
        : false;
    revalidateDependencies();
    return ok({ ignoreRules: txResult.next, ignored: txResult.ignored, rescanQueued });
  } catch (error) {
    return toDependencyActionError(error, "ignoreDependencyAction");
  }
};

/**
 * Removes an ignore rule. Un-ignoring can't be computed without registry data, so it queues a re-check
 * (bypassing the "Check now" cooldown) and the page shows "Re-checking…".
 */
export const removeIgnoreRuleAction = async (
  input: IgnoreDependencyInput,
): Promise<ActionResult<IgnoreRulesResult>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = ignoreDependencyInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }

    const txResult = await prisma.$transaction(async (tx) => {
      const locked = await lockAndReadIgnoreRules(tx, parsed.data.projectId, user.id);
      if (!locked) {
        return { status: "not_found" as const, message: "Project not found." };
      }
      const rules = readIgnoreRules(locked.ignoreRules);
      const target: IgnoreRuleValue = { name: parsed.data.name, versions: parsed.data.versions };
      const next = rules.filter((rule) => !sameIgnoreRule(rule, target));
      if (next.length === rules.length) {
        return { status: "not_found" as const, message: "Ignore rule not found." };
      }
      await tx.dependencyProject.update({
        where: { id: parsed.data.projectId },
        data: { ignoreRules: next },
      });
      return { status: "updated" as const, next, scanStatus: locked.scanStatus };
    });
    if (txResult.status === "not_found") {
      return fail("NOT_FOUND", txResult.message);
    }

    const rescanQueued = await queueRecheck(
      parsed.data.projectId,
      user.id,
      "removeIgnoreRuleAction",
      txResult.scanStatus,
    );
    revalidateDependencies();
    return ok({ ignoreRules: txResult.next, ignored: 0, rescanQueued });
  } catch (error) {
    return toDependencyActionError(error, "removeIgnoreRuleAction");
  }
};

export interface AllowBreakingRulesResult {
  allowBreakingRules: AllowBreakingRuleValue[];
  rescanQueued: boolean;
}

/**
 * Allows a breaking/major update above `maxUpdateLevel` either once (for an exact `version`) or
 * always (when `version` is omitted), and queues a re-check so the row updates right away.
 */
export const allowBreakingDependencyAction = async (
  input: AllowBreakingDependencyInput,
): Promise<ActionResult<AllowBreakingRulesResult>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = allowBreakingDependencyInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }
    const ruleParsed = allowBreakingRuleSchema.safeParse({
      name: parsed.data.name,
      version: parsed.data.version,
    });
    if (!ruleParsed.success) {
      return invalidInput(ruleParsed.error);
    }
    const hasVersion = ruleParsed.data.version !== undefined && ruleParsed.data.version !== "";
    const rule: AllowBreakingRuleValue = hasVersion
      ? { name: ruleParsed.data.name, version: ruleParsed.data.version }
      : { name: ruleParsed.data.name };

    const txResult = await prisma.$transaction(async (tx) => {
      const locked = await lockAndReadAllowBreakingRules(tx, parsed.data.projectId, user.id);
      if (!locked) {
        return { status: "not_found" as const };
      }
      const rules = readAllowBreakingRules(locked.allowBreakingRules);
      if (rules.some((r) => sameAllowBreakingRule(r, rule))) {
        return { status: "duplicate" as const, rules };
      }
      if (rules.length >= MAX_IGNORE_RULES) {
        return { status: "limit" as const };
      }
      const next = [...rules, rule];
      await tx.dependencyProject.update({
        where: { id: parsed.data.projectId },
        data: { allowBreakingRules: next },
      });
      return { status: "updated" as const, next, scanStatus: locked.scanStatus };
    });
    if (txResult.status === "not_found") {
      return fail("NOT_FOUND", "Project not found.");
    }
    if (txResult.status === "duplicate") {
      return ok({ allowBreakingRules: txResult.rules, rescanQueued: false });
    }
    if (txResult.status === "limit") {
      return fail(
        "INVALID_INPUT",
        `A project can have at most ${MAX_IGNORE_RULES} breaking-update overrides.`,
      );
    }
    const rescanQueued = await queueRecheck(
      parsed.data.projectId,
      user.id,
      "allowBreakingDependencyAction",
      txResult.scanStatus,
    );
    revalidateDependencies();
    return ok({ allowBreakingRules: txResult.next, rescanQueued });
  } catch (error) {
    return toDependencyActionError(error, "allowBreakingDependencyAction");
  }
};

/**
 * Removes a breaking-update override and queues a re-check.
 */
export const removeAllowBreakingRuleAction = async (
  input: AllowBreakingDependencyInput,
): Promise<ActionResult<AllowBreakingRulesResult>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = allowBreakingDependencyInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }

    const txResult = await prisma.$transaction(async (tx) => {
      const locked = await lockAndReadAllowBreakingRules(tx, parsed.data.projectId, user.id);
      if (!locked) {
        return { status: "not_found" as const, message: "Project not found." };
      }
      const rules = readAllowBreakingRules(locked.allowBreakingRules);
      const target: AllowBreakingRuleValue = {
        name: parsed.data.name,
        version: parsed.data.version,
      };
      const next = rules.filter((rule) => !sameAllowBreakingRule(rule, target));
      if (next.length === rules.length) {
        return { status: "not_found" as const, message: "Breaking-update override not found." };
      }
      await tx.dependencyProject.update({
        where: { id: parsed.data.projectId },
        data: { allowBreakingRules: next },
      });
      return { status: "updated" as const, next, scanStatus: locked.scanStatus };
    });
    if (txResult.status === "not_found") {
      return fail("NOT_FOUND", txResult.message);
    }

    const rescanQueued = await queueRecheck(
      parsed.data.projectId,
      user.id,
      "removeAllowBreakingRuleAction",
      txResult.scanStatus,
    );
    revalidateDependencies();
    return ok({ allowBreakingRules: txResult.next, rescanQueued });
  } catch (error) {
    return toDependencyActionError(error, "removeAllowBreakingRuleAction");
  }
};

/**
 * Dismisses or restores a security advisory on a user's dependency project.
 */
export const dismissAdvisoryAction = async (
  input: DismissAdvisoryInput,
): Promise<ActionResult<{ dismissed: boolean }>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = dismissAdvisoryInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    if (!(await isDepsEnabled())) {
      return fail("UNAVAILABLE", DISABLED_MESSAGE);
    }

    const project = await prisma.dependencyProject.findFirst({
      where: { id: parsed.data.projectId, userId: user.id },
      select: { id: true },
    });
    if (!project) {
      return fail("NOT_FOUND", "Project not found.");
    }

    const updated = await prisma.dependencyAdvisory.updateMany({
      where: { id: parsed.data.advisoryId, projectId: project.id },
      data: { dismissedAt: parsed.data.dismissed ? new Date() : null },
    });
    if (updated.count === 0) {
      return fail("NOT_FOUND", "Advisory not found.");
    }

    revalidateDependencies();
    return ok({ dismissed: parsed.data.dismissed });
  } catch (error) {
    return toDependencyActionError(error, "dismissAdvisoryAction");
  }
};
