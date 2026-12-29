import { UnrecoverableError, Worker } from "bullmq";
import type { Job, Queue } from "bullmq";

import { loadDepsEnabled } from "@repopulse/db";
import type { PrismaClient } from "@repopulse/db";
import {
  buildCommitMessage,
  buildPrBody,
  buildPrTitle,
  buildTargets,
  depsBranchName,
  formatBaseFile,
  groupCapability,
  groupUpdates,
  isManifestRewriteError,
  isValidGroupKey,
  manifestNeedsLockfile,
  MAX_LOCKFILE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_SANDBOX_FILES,
  parseTarget,
  rewriteDockerCompose,
  rewriteDockerfile,
  rewriteGitHubWorkflow,
  rewritePackageJson,
  rewritePnpmWorkspace,
  rewritePyproject,
  rewriteRequirements,
  SKIPPED_DIRECTORIES,
} from "@repopulse/deps";
import type {
  ManifestEdit,
  PrUpdate,
  RangeSyntax,
  SandboxPackageManager,
  SkippedUpdate,
  TargetSelection,
} from "@repopulse/deps";
import {
  GitHubAppAuthError,
  GitHubRateLimitError,
  GitHubRepositoryNotFoundError,
  gitBlobSha,
  RefUpdateConflictError,
} from "@repopulse/github";
import { resolveAppBaseUrl } from "@repopulse/notifications";
import { DEPS_QUEUE_NAMES, rateLimitDelayMs } from "@repopulse/queue";
import type { DepsUpdateJobData, Redis } from "@repopulse/queue";

import {
  analyzeProject,
  createSnapshotReader,
  lookupRegistries,
  planAnalysis,
  rowKey,
} from "../analysis.js";
import type { AnalyzedManifest, PlannedDependency, RegistryLookupFn } from "../analysis.js";
import type { GitHubAccess } from "../github-access.js";
import { defaultGitHubApi } from "../github-api.js";
import type { GitHubApi, Octokit } from "../github-api.js";
import { createLogger } from "../logger.js";
import type { BlobCache, LockfileCache, TreeCache } from "../registry-cache.js";
import {
  SandboxBusyError,
  SandboxLockError,
  SandboxUnavailableError,
  validateLockfile,
} from "../sandbox-client.js";
import type { SandboxClient } from "../sandbox-client.js";
import {
  enqueuePullRequestNotificationIntents,
  flushOutboxBestEffort,
  publish,
} from "./notify-jobs.js";
import type { NotifyQueue } from "./notify-jobs.js";
import { ownerHasPermission, revokePullRequestMode } from "./repo-access.js";

const log = createLogger("deps-update");

const toSandboxPackageManager = (pm: string | undefined): SandboxPackageManager | null => {
  if (pm === undefined) {
    return null;
  }
  switch (pm) {
    case "NPM":
    case "PNPM":
    case "BUN":
    case "UV":
    case "POETRY": {
      return pm;
    }
    default: {
      return null;
    }
  }
};

export const EMPTY_GROUP_COMMENT =
  "All updates in this group were applied or are no longer wanted. Closing this pull request.";
const UPDATE_FAILED_MESSAGE =
  "The update pull request could not be created. It will be retried later.";

export interface DepsUpdateDeps {
  prisma: PrismaClient;
  redis: Pick<Redis, "publish">;
  updateQueue: Pick<Queue<DepsUpdateJobData>, "rateLimit">;
  notifyQueue: NotifyQueue;
  access: Pick<GitHubAccess, "apps" | "resolveInstallation" | "installationToken" | "invalidate">;
  github?: Pick<
    GitHubApi,
    | "createOctokit"
    | "fetchGitTree"
    | "readBlobs"
    | "getCollaboratorPermission"
    | "getUserLoginById"
    | "getPullRequestState"
    | "inspectBranch"
    | "treeHasContent"
    | "commitFiles"
    | "upsertPullRequest"
    | "closePullRequest"
  >;
  /** Registry lookups that revalidate (the update recomputes the group from fresh registry data). */
  registry: RegistryLookupFn;
  blobCache?: BlobCache | null;
  lockCache?: LockfileCache | null;
  treeCache?: TreeCache | null;
  loadDepsEnabled?: () => Promise<boolean>;
  /** `null` = no sandbox configured: groups that need a lockfile are refused. */
  sandbox: SandboxClient | null;
  appBaseUrl?: string;
  now?: () => Date;
}

export type DepsUpdateOutcome =
  | { status: "SKIPPED"; reason: "DISABLED" | "PROJECT_GONE" | "MODE_CHANGED" | "NO_PR_SLOT" }
  | { status: "CLOSED"; number: number }
  | { status: "MERGED"; number: number }
  | { status: "NOTHING_TO_DO" }
  | { status: "EDITED"; number: number }
  | {
      status: "OPENED" | "UPDATED" | "UNCHANGED";
      number: number;
      headSha: string;
      files: string[];
    };

/** A user-safe refusal: the job fails without retries and the PR card shows `message` (SSE `FAILED`). */
class RefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusalError";
  }
}

class BranchEditedDuringWriteError extends Error {
  constructor() {
    super("Branch was edited during write preparation.");
    this.name = "BranchEditedDuringWriteError";
  }
}

const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const dirname = (path: string): string => {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
};

/**
 * Registry / index config the package manager would read. Sent so the sandbox can detect a custom registry and
 * answer `UNSUPPORTED_REGISTRY` (it deletes these files before running): never sending them would let a lockfile
 * meant for a private registry be regenerated against the public one (dependency confusion).
 */
const NPM_REGISTRY_CONFIG_FILES = [
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "bunfig.toml",
  ".bunfig.toml",
];
const PYTHON_REGISTRY_CONFIG_FILES = ["pip.conf", "pip.ini", "poetry.toml", "uv.toml"];
const NPM_WORKSPACE_FILES = new Set([
  "package.json",
  "pnpm-workspace.yaml",
  ...NPM_REGISTRY_CONFIG_FILES,
]);
const PYTHON_WORKSPACE_FILES = new Set([
  "pyproject.toml",
  ".python-version",
  ...PYTHON_REGISTRY_CONFIG_FILES,
]);

/**
 * Workspace files the sandbox needs: manifests and registry config under the lockfile's directory (no source code),
 * plus the lockfile.
 */
export const workspaceFilePaths = (
  entries: readonly { path: string; type: string }[],
  lockfilePath: string,
  packageManager: SandboxPackageManager,
): string[] => {
  const workdir = dirname(lockfilePath);
  const names =
    packageManager === "UV" || packageManager === "POETRY"
      ? PYTHON_WORKSPACE_FILES
      : NPM_WORKSPACE_FILES;
  const paths = entries
    .filter((entry) => entry.type === "blob")
    .map((entry) => entry.path)
    .filter((path) => workdir === "" || path.startsWith(`${workdir}/`))
    .filter((path) => names.has(basename(path)))
    .filter(
      (path) =>
        !path
          .split("/")
          .slice(0, -1)
          .some((segment) => SKIPPED_DIRECTORIES.has(segment)),
    );
  return [...new Set([...paths, lockfilePath])].toSorted();
};

const sameTargets = (stored: readonly string[], planned: readonly string[]): boolean => {
  if (stored.length !== planned.length) {
    return false;
  }
  const sortedStored = stored.toSorted();
  const sortedPlanned = planned.toSorted();
  return sortedStored.every((target, index) => target === sortedPlanned[index]);
};

type PlannedOutdatedItem = PlannedDependency & {
  selection: TargetSelection & { targetVersion: string; newDeclared: string };
};

type GroupItem = PlannedOutdatedItem & {
  name: string;
  manifestPath: string;
  level: PlannedDependency["selection"]["level"];
};

/**
 * `deps-update` job: server-side checks (mode, PR ownership, App installation, the owner's write
 * permission on every job), recompute the group from stored rows + fresh registry data, span-edit the manifests,
 * regenerate lockfiles in the sandbox (validated here), commit to `repopulse/deps/<groupKey>` unless someone else
 * pushed there, and open or refresh the PR.
 */
export const processDepsUpdate = async (
  job: Job<DepsUpdateJobData>,
  deps: DepsUpdateDeps,
  signal?: AbortSignal,
): Promise<DepsUpdateOutcome> => {
  const { prisma } = deps;
  const { projectId, groupKey } = job.data;
  const ctx = { queue: DEPS_QUEUE_NAMES.update, jobId: job.id, projectId, groupKey };
  const now = () => deps.now?.() ?? new Date();

  const enabled = deps.loadDepsEnabled
    ? await deps.loadDepsEnabled()
    : await loadDepsEnabled(prisma);
  if (!enabled) {
    log.info(ctx, `project ${projectId}: dependency checks are disabled; update skipped`);
    return { status: "SKIPPED", reason: "DISABLED" };
  }
  const project = await prisma.dependencyProject.findUnique({ where: { id: projectId } });
  if (!project) {
    return { status: "SKIPPED", reason: "PROJECT_GONE" };
  }
  const initialPrRow = await prisma.dependencyPullRequest.findUnique({
    where: { projectId_groupKey: { projectId, groupKey } },
  });
  let latestPrRow = initialPrRow;
  const label = `${project.fullName} [${groupKey}]`;

  const failed = async (message: string) => {
    await publish(deps.redis, project.userId, {
      type: "DEPS_PULL_REQUEST_UPDATED",
      projectId,
      fullName: project.fullName,
      groupKey,
      state: "FAILED",
      number: latestPrRow?.number ?? null,
      htmlUrl: latestPrRow?.htmlUrl ?? null,
      message,
    });
  };

  try {
    if (!isValidGroupKey(groupKey)) {
      throw new RefusalError("Invalid pull request group.");
    }
    for (let attempt = 0; ; attempt += 1) {
      const currentPrRow =
        attempt === 0
          ? initialPrRow
          : await prisma.dependencyPullRequest.findUnique({
              where: { projectId_groupKey: { projectId, groupKey } },
            });
      latestPrRow = currentPrRow;
      if (
        attempt > 0 &&
        initialPrRow?.state === "OPEN" &&
        currentPrRow !== null &&
        (currentPrRow.state === "CLOSED" ||
          currentPrRow.state === "MERGED" ||
          currentPrRow.state === "EDITED")
      ) {
        return { status: "NOTHING_TO_DO" };
      }
      try {
        return await runUpdate(job, deps, project, currentPrRow, signal, now);
      } catch (error) {
        // A push raced our ref update: start again from step 2 once.
        if (error instanceof RefUpdateConflictError && attempt === 0) {
          log.warn({ ...ctx, err: error }, `${label}: ${error.message}; retrying once`);
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof RefusalError) {
      log.warn({ ...ctx, err: error }, `${label}: refused: ${error.message}`);
      await failed(error.message);
      throw new UnrecoverableError(error.message);
    }
    if (error instanceof SandboxBusyError) {
      const delayMs = Math.max(1000, error.retryAfterSeconds * 1000);
      if (typeof deps.updateQueue?.rateLimit === "function") {
        await deps.updateQueue.rateLimit(delayMs);
      }
      log.warn(
        { ...ctx, delayMs, retryAfterSeconds: error.retryAfterSeconds },
        `${label}: lockfile sandbox busy; pausing deps-update for ${Math.ceil(delayMs / 1000)}s`,
      );
      // oxlint-disable-next-line unicorn/throw-new-error -- BullMQ Worker.RateLimitError() is a static factory, not a constructor.
      throw Worker.RateLimitError();
    }
    if (error instanceof GitHubRateLimitError) {
      const delayMs = rateLimitDelayMs(error.resetAt, now());
      await deps.updateQueue.rateLimit(delayMs);
      log.warn(
        { ...ctx, delayMs },
        `${label}: GitHub rate limit exceeded; pausing deps-update for ${Math.ceil(delayMs / 1000)}s`,
      );
      // oxlint-disable-next-line unicorn/throw-new-error -- BullMQ Worker.RateLimitError() is a static factory, not a constructor.
      throw Worker.RateLimitError();
    }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    log.warn(
      { ...ctx, attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1, err: error },
      `${label}: attempt ${job.attemptsMade + 1}/${job.opts.attempts ?? 1} failed: ${Error.isError(error) ? error.message : String(error)}`,
    );
    if (finalAttempt) {
      await failed(
        error instanceof SandboxBusyError || error instanceof SandboxUnavailableError
          ? error.message
          : UPDATE_FAILED_MESSAGE,
      );
    }
    throw error;
  }
};

type ProjectRow = NonNullable<Awaited<ReturnType<PrismaClient["dependencyProject"]["findUnique"]>>>;
type PrRow = Awaited<ReturnType<PrismaClient["dependencyPullRequest"]["findUnique"]>>;
type SnapshotResult = Awaited<ReturnType<NonNullable<DepsUpdateDeps["github"]>["fetchGitTree"]>>;

const jobLog = async (job: Job, line: string): Promise<void> => {
  try {
    if (typeof job.log === "function") {
      await job.log(line);
    }
  } catch {
    // the job log is best effort
  }
};

const verifyUpdateAccess = async (params: {
  job: Job<DepsUpdateJobData>;
  deps: DepsUpdateDeps;
  github: NonNullable<DepsUpdateDeps["github"]>;
  project: ProjectRow;
  prRow: PrRow;
  now: () => Date;
}): Promise<
  { status: "ok"; octokit: Octokit } | { status: "outcome"; outcome: DepsUpdateOutcome }
> => {
  const { job, deps, github, project, prRow, now } = params;
  const { prisma } = deps;
  const { groupKey } = job.data;

  if (project.updateMode === "NOTIFY") {
    throw new RefusalError("Pull requests are turned off for this project (notify-only mode).");
  }
  if (job.data.trigger === "auto" && project.updateMode !== "AUTO_PR") {
    return { status: "outcome", outcome: { status: "SKIPPED", reason: "MODE_CHANGED" } };
  }
  const ownership = await prisma.dependencyPrOwner.findUnique({ where: { projectId: project.id } });
  if (!ownership || ownership.githubRepoId !== project.githubRepoId) {
    throw new RefusalError("Another RepoPulse user manages pull requests for this repository.");
  }
  const apps = await deps.access.apps();
  if (apps.length === 0) {
    throw new RefusalError(
      "The GitHub App is not set up. Ask the administrator to configure it in Admin → GitHub App.",
    );
  }
  const user = await prisma.user.findUnique({
    where: { id: project.userId },
    select: { id: true, githubId: true, githubLogin: true },
  });
  if (!user) {
    throw new RefusalError("The project owner no longer exists.");
  }

  const loseAccess = async (reason: string): Promise<never> => {
    await revokePullRequestMode(deps, project, prRow?.id ?? null, now());
    throw new RefusalError(`${reason} The project was switched to notify-only.`);
  };

  // Strict: only a confirmed "not installed" switches the project to notify-only. Rejected App credentials or a
  // request that failed (both `GitHubAppAuthError`) refuse this job and leave the mode and PR ownership alone.
  let matched: Awaited<ReturnType<typeof deps.access.resolveInstallation>>;
  try {
    matched = await deps.access.resolveInstallation(project.owner, project.name, {
      preferredAppId: project.githubAppId,
      strict: true,
    });
  } catch (error) {
    if (error instanceof GitHubAppAuthError) {
      log.warn(
        {
          queue: DEPS_QUEUE_NAMES.update,
          jobId: job.id,
          projectId: project.id,
          groupKey,
          err: error,
        },
        `${project.fullName}: GitHub App installation lookup failed: ${error.message}`,
      );
      throw new RefusalError(
        "The GitHub App could not be reached or its credentials were rejected. Try again later or ask the administrator to check Admin → GitHub App.",
      );
    }
    throw error;
  }
  if (!matched) {
    return await loseAccess(`The GitHub App is not installed on ${project.fullName}.`);
  }
  if (project.githubAppId !== matched.app.auth.appId) {
    try {
      await prisma.dependencyProject.update({
        where: { id: project.id },
        data: { githubAppId: matched.app.auth.appId },
        select: { id: true },
      });
    } catch {
      // Best-effort remembrance of matched App.
    }
  }
  const token = await deps.access.installationToken(
    matched.app,
    matched.installationId,
    project.githubRepoId,
    "write",
  );
  const octokit = github.createOctokit({ accessToken: token });

  if (!(await ownerHasPermission(prisma, github, octokit, project, user, "write"))) {
    return await loseAccess(`You no longer have write access to ${project.fullName}.`);
  }
  return { status: "ok", octokit };
};

const loadUpdateSnapshot = async (params: {
  deps: DepsUpdateDeps;
  github: NonNullable<DepsUpdateDeps["github"]>;
  octokit: Octokit;
  project: ProjectRow;
  signal: AbortSignal | undefined;
}): Promise<{ snapshot: SnapshotResult; baseCommitSha: string }> => {
  const { deps, github, octokit, project, signal } = params;
  const sha = project.lastScannedSha;
  const cachedTree =
    sha !== null && sha.length > 0 && deps.treeCache
      ? await deps.treeCache.get(project.githubRepoId, sha)
      : null;
  let snapshot: SnapshotResult;
  try {
    snapshot = await github.fetchGitTree({
      owner: project.owner,
      name: project.name,
      repositoryId: Number(project.githubRepoId),
      ...(cachedTree && sha !== null && sha.length > 0 ? { knownCommitSha: sha } : {}),
      octokit,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error instanceof GitHubRepositoryNotFoundError) {
      throw new RefusalError(`${project.fullName} was not found on GitHub.`);
    }
    throw error;
  }
  if (snapshot.commitSha === null || snapshot.commitSha.length === 0) {
    throw new RefusalError(`${project.fullName} has no commits on its default branch.`);
  }
  const baseCommitSha = snapshot.commitSha;
  if (snapshot.unchanged === true && cachedTree) {
    snapshot = { ...snapshot, entries: cachedTree.entries, truncated: cachedTree.truncated };
  } else if (deps.treeCache) {
    await deps.treeCache.set(BigInt(snapshot.repository.id), baseCommitSha, {
      entries: snapshot.entries,
      truncated: snapshot.truncated,
    });
  }
  return { snapshot, baseCommitSha };
};

const isPlannedOutdatedItem = (item: PlannedDependency): item is PlannedOutdatedItem =>
  item.selection.status === "OUTDATED" &&
  item.selection.targetVersion !== null &&
  item.selection.newDeclared !== null;

const planGroupUpdates = async (params: {
  deps: DepsUpdateDeps;
  project: ProjectRow;
  groupKey: string;
  analysis: Awaited<ReturnType<typeof analyzeProject>>;
  signal: AbortSignal | undefined;
  now: () => Date;
}) => {
  const { deps, project, groupKey, analysis, signal, now } = params;
  const [manifestRows, updateRows] = await Promise.all([
    deps.prisma.dependencyManifest.findMany({ where: { projectId: project.id } }),
    deps.prisma.dependencyUpdate.findMany({
      where: { projectId: project.id, status: { in: ["OUTDATED", "DISMISSED"] } },
    }),
  ]);
  const pathById = new Map(manifestRows.map((m) => [m.id, m.path]));
  const outdatedKeys = new Set<string>();
  const dismissed = new Map<string, string>();
  for (const row of updateRows) {
    const path = pathById.get(row.manifestId);
    if (path === undefined || path.length === 0) {
      continue;
    }
    const key = rowKey(path, row.name, row.kind, row.group);
    if (row.status === "OUTDATED") {
      outdatedKeys.add(key);
    } else if (row.targetVersion !== null && row.targetVersion.length > 0) {
      dismissed.set(key, row.targetVersion);
    }
  }
  const isCandidate = (
    manifest: AnalyzedManifest,
    d: { dependency: { name: string; kind: string; group: string } },
  ) =>
    outdatedKeys.has(
      rowKey(manifest.detected.path, d.dependency.name, d.dependency.kind, d.dependency.group),
    );
  const lookups = await lookupRegistries(
    analysis.manifests.flatMap((m) =>
      m.dependencies
        .filter((d) => d.dependency.supported && isCandidate(m, d))
        .map((d) => ({ ecosystem: d.ecosystem, name: d.dependency.name })),
    ),
    deps.registry,
    signal,
  );
  const planned = planAnalysis(
    analysis.manifests,
    lookups,
    project,
    dismissed,
    now(),
    isCandidate,
  ).filter(isPlannedOutdatedItem);
  const items: GroupItem[] = [];
  for (const item of planned) {
    items.push({
      ...item,
      name: item.dependency.name,
      manifestPath: item.manifest.detected.path,
      level: item.selection.level,
    });
  }
  return groupUpdates(items, project.groupMode, project.maxOpenPrs).find(
    (candidate) => candidate.groupKey === groupKey,
  );
};

const rewriteManifestFile = (file: string, text: string, fileEdits: ManifestEdit[]): string => {
  const name = basename(file);
  if (name === "package.json") {
    return rewritePackageJson(text, fileEdits, file);
  }
  if (name === "pnpm-workspace.yaml") {
    return rewritePnpmWorkspace(text, fileEdits, file);
  }
  if (name === "pyproject.toml") {
    return rewritePyproject(text, fileEdits, file);
  }
  if (name === "Dockerfile" || /\.dockerfile$/iu.test(name) || /^dockerfile\./iu.test(name)) {
    return rewriteDockerfile(text, fileEdits, file);
  }
  if (/^(?:docker-)?compose.*\.ya?ml$/iu.test(name)) {
    return rewriteDockerCompose(text, fileEdits, file);
  }
  if (file.startsWith(".github/workflows/") && /\.ya?ml$/iu.test(name)) {
    return rewriteGitHubWorkflow(text, fileEdits, file);
  }
  return rewriteRequirements(text, fileEdits, file);
};

const buildManifestEdits = async (
  reader: ReturnType<typeof createSnapshotReader>,
  updates: readonly GroupItem[],
): Promise<{ changed: Map<string, string>; included: GroupItem[]; skipped: SkippedUpdate[] }> => {
  const edits = new Map<string, ManifestEdit[]>();
  const skipped: SkippedUpdate[] = [];
  const included: GroupItem[] = [];
  for (const update of updates) {
    const { dependency, selection } = update;
    const { newDeclared } = selection;
    if (newDeclared === dependency.declared && !manifestNeedsLockfile(update.manifest.detected)) {
      skipped.push({
        name: dependency.name,
        manifestPath: update.manifestPath,
        reason: `the declared range already allows ${selection.targetVersion} and there is no lockfile to update`,
      });
      continue;
    }
    if (
      newDeclared === dependency.declared &&
      update.manifest.detected.format === "pnpm-workspace" &&
      !selection.currentFromLockfile
    ) {
      skipped.push({
        name: dependency.name,
        manifestPath: update.manifestPath,
        reason: "this catalog entry is not referenced in the lockfile",
      });
      continue;
    }
    included.push(update);
    if (newDeclared === dependency.declared) {
      continue;
    }
    const list = edits.get(dependency.file) ?? [];
    list.push({
      name: dependency.name,
      kind: dependency.kind,
      group: dependency.group,
      from: dependency.declared,
      to: newDeclared,
      ...("hashes" in dependency && Array.isArray(dependency.hashes) && dependency.hashes.length > 0
        ? { hashes: update.targetRelease?.sha256 ?? [] }
        : {}),
    });
    edits.set(dependency.file, list);
  }

  const changed = new Map<string, string>();
  if (included.length === 0) {
    return { changed, included, skipped };
  }
  for (const [file, fileEdits] of edits) {
    const text = await reader.read(file);
    if (text === null) {
      throw new RefusalError(`${file} could not be read.`);
    }
    try {
      const next = rewriteManifestFile(file, text, fileEdits);
      if (next !== text) {
        changed.set(file, next);
      }
    } catch (error) {
      if (isManifestRewriteError(error)) {
        throw new RefusalError(`The manifest could not be updated safely (${error.message}).`);
      }
      throw error;
    }
  }
  return { changed, included, skipped };
};

const planKey = (name: string, kind: string, group: string): string => `${name}\0${kind}\0${group}`;

const exactPinSpec = (rangeSyntax: RangeSyntax, targetVersion: string): string | null => {
  switch (rangeSyntax) {
    case "npm": {
      return targetVersion;
    }
    case "pep440":
    case "poetry": {
      return `==${targetVersion}`;
    }
    default: {
      return null;
    }
  }
};

const buildPinnedManifestFiles = (
  sandboxManager: SandboxPackageManager,
  lockUpdates: readonly GroupItem[],
  readFinalContent: (path: string) => string | undefined,
): { path: string; contentBase64: string }[] => {
  if (sandboxManager === "UV") {
    return [];
  }
  const editsByFile = new Map<string, ManifestEdit[]>();
  const seen = new Set<string>();
  for (const update of lockUpdates) {
    const { dependency, selection } = update;
    const finalDeclared = selection.newDeclared;
    const pinSpec = exactPinSpec(dependency.rangeSyntax, selection.targetVersion);
    if (pinSpec === null) {
      return [];
    }
    if (finalDeclared === pinSpec) {
      continue;
    }
    if (dependency.span === null || readFinalContent(dependency.file) === undefined) {
      return [];
    }
    const dedupeKey = `${dependency.file}\0${planKey(dependency.name, dependency.kind, dependency.group)}\0${finalDeclared}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    const list = editsByFile.get(dependency.file) ?? [];
    list.push({
      name: dependency.name,
      kind: dependency.kind,
      group: dependency.group,
      from: finalDeclared,
      to: pinSpec,
    });
    editsByFile.set(dependency.file, list);
  }
  if (editsByFile.size === 0) {
    return [];
  }
  const pinnedFiles: { path: string; contentBase64: string }[] = [];
  for (const [file, fileEdits] of editsByFile) {
    const finalText = readFinalContent(file);
    if (finalText === undefined) {
      return [];
    }
    try {
      const pinnedText = rewriteManifestFile(file, finalText, fileEdits);
      pinnedFiles.push({
        path: file,
        contentBase64: Buffer.from(pinnedText, "utf-8").toString("base64"),
      });
    } catch (error) {
      if (isManifestRewriteError(error)) {
        return [];
      }
      throw error;
    }
  }
  return pinnedFiles;
};

const regenerateLockfiles = async (params: {
  job: Job<DepsUpdateJobData>;
  deps: DepsUpdateDeps;
  project: ProjectRow;
  label: string;
  entries: SnapshotResult["entries"];
  reader: ReturnType<typeof createSnapshotReader>;
  groupManifests: readonly AnalyzedManifest[];
  lockfiles: readonly string[];
  included: readonly GroupItem[];
  changed: Map<string, string>;
  signal: AbortSignal | undefined;
}): Promise<void> => {
  const {
    job,
    deps,
    project,
    label,
    entries,
    reader,
    groupManifests,
    lockfiles,
    included,
    changed,
    signal,
  } = params;
  for (const lockfilePath of lockfiles) {
    const manifests = groupManifests.filter(
      (m) => m.detected.lockfilePath === lockfilePath && manifestNeedsLockfile(m.detected),
    );
    const [firstManifest] = manifests;
    const packageManager = firstManifest?.detected.packageManager;
    const sandboxManager = toSandboxPackageManager(packageManager);
    if (!firstManifest || !packageManager || !sandboxManager || !deps.sandbox) {
      throw new RefusalError(`${lockfilePath} cannot be regenerated.`);
    }
    const paths = workspaceFilePaths(entries, lockfilePath, sandboxManager);
    if (paths.length > MAX_SANDBOX_FILES) {
      throw new RefusalError("The workspace has too many manifests for lockfile regeneration.");
    }
    const small = await reader.readMany(
      paths.filter((p) => p !== lockfilePath),
      MAX_MANIFEST_BYTES,
    );
    const lockText = await reader.read(lockfilePath, MAX_LOCKFILE_BYTES);
    if (lockText === null) {
      throw new RefusalError(`${lockfilePath} could not be read (larger than 20 MiB?).`);
    }
    const files = paths.flatMap((path) => {
      const content = changed.get(path) ?? (path === lockfilePath ? lockText : small.get(path));
      return content === undefined
        ? []
        : [{ path, contentBase64: Buffer.from(content, "utf-8").toString("base64") }];
    });
    const lockUpdates = included.filter((u) => u.manifest.detected.lockfilePath === lockfilePath);
    const upgrade = [
      ...new Map(
        lockUpdates.map((u) => [
          `${u.name}@${u.selection.targetVersion}`,
          { name: u.name, version: u.selection.targetVersion },
        ]),
      ).values(),
    ];
    const pinnedFiles = buildPinnedManifestFiles(
      sandboxManager,
      lockUpdates,
      (path) => changed.get(path) ?? small.get(path),
    );
    const workdir = dirname(lockfilePath);
    let result: { path: string; text: string };
    try {
      result = await deps.sandbox.lock(
        {
          packageManager: sandboxManager,
          workdir,
          files,
          ...(pinnedFiles.length > 0 ? { pinnedFiles } : {}),
          upgrade,
          lockfileOnly:
            project.rangeStrategy === "LOCKFILE_ONLY" ||
            lockUpdates.some(
              (u) => (u.selection.newDeclared ?? u.dependency.declared) === u.dependency.declared,
            ),
          expectLockfile: lockfilePath,
        },
        signal,
      );
      validateLockfile(result, {
        packageManager,
        expectLockfile: lockfilePath,
        inputFormatVersion: firstManifest.lockfileFormatVersion,
        importers: manifests.map((manifest) => {
          const manifestPlanned = new Map(
            lockUpdates
              .filter((u) => u.manifest === manifest)
              .map((u) => [planKey(u.dependency.name, u.dependency.kind, u.dependency.group), u]),
          );
          return {
            importer: manifest.detected.lockfileImporter,
            ecosystem: manifest.detected.ecosystem,
            dependencies: manifest.dependencies.map((d) => ({
              name: d.dependency.name,
              declared:
                manifestPlanned.get(
                  planKey(d.dependency.name, d.dependency.kind, d.dependency.group),
                )?.selection.newDeclared ?? d.dependency.declared,
              group: d.dependency.group,
            })),
            expected: [...manifestPlanned.values()].map((u) => ({
              name: u.name,
              version: u.selection.targetVersion,
              group: u.dependency.group,
              optionalInLockfile:
                manifest.detected.format === "pnpm-workspace" && !u.selection.currentFromLockfile,
            })),
          };
        }),
      });
    } catch (error) {
      if (error instanceof SandboxLockError) {
        // The tool's output goes to the job log only, never into the PR or the SSE message.
        if (error.stderrTail) {
          await jobLog(job, `sandbox ${error.code}: ${error.stderrTail.slice(-2048)}`);
        }
        log.warn(
          {
            queue: DEPS_QUEUE_NAMES.update,
            jobId: job.id,
            projectId: project.id,
            groupKey: job.data.groupKey,
            code: error.code,
          },
          `${label}: sandbox ${error.code}`,
        );
        throw new RefusalError(error.message);
      }
      throw error;
    }
    if (result.text !== lockText) {
      changed.set(lockfilePath, result.text);
    }
  }
};

const ensureBotBranchCommit = async (params: {
  deps: DepsUpdateDeps;
  github: NonNullable<DepsUpdateDeps["github"]>;
  octokit: Octokit;
  project: ProjectRow;
  prRow: PrRow;
  repo: SnapshotResult["repository"];
  baseCommitSha: string;
  remoteConflicted: boolean;
  branch: string;
  files: { path: string; content: string }[];
  message: string;
  intent: Awaited<ReturnType<PrismaClient["dependencyBranchWriteIntent"]["findUnique"]>>;
}): Promise<
  | { status: "edited"; outcome: DepsUpdateOutcome }
  | { status: "ok"; headSha: string; recovered: boolean; committed: boolean }
> => {
  const {
    deps,
    github,
    octokit,
    project,
    prRow,
    repo,
    baseCommitSha,
    remoteConflicted,
    branch,
    files,
    message,
    intent,
  } = params;
  const { groupKey } = { groupKey: prRow?.groupKey ?? branch.slice("repopulse/deps/".length) };
  const intentWhere = { projectId_groupKey: { projectId: project.id, groupKey } };
  let state = await github.inspectBranch(
    octokit,
    repo.owner,
    repo.name,
    branch,
    intent?.commitSha ?? prRow?.headSha ?? null,
  );
  // A failed ref write can leave either the saved PR head or an earlier, not-yet-saved bot
  // push in place. Trust only these exact durable SHAs, never other branch content.
  if (
    state.status === "edited" &&
    (intent?.previousHeadSha === state.headSha || prRow?.headSha === state.headSha)
  ) {
    state = { status: "owned", headSha: state.headSha };
  }
  if (state.status === "edited") {
    if (!prRow || prRow.state === "MERGED" || prRow.state === "CLOSED") {
      throw new RefusalError(
        `The branch ${branch} already exists and was not created by RepoPulse. Delete it to let RepoPulse open the pull request.`,
      );
    }
    return { status: "edited", outcome: await markEdited(deps, project, prRow, branch) };
  }

  const recovered = state.status === "owned" && Boolean(intent) && state.headSha !== prRow?.headSha;
  const plannedPaths = new Set(files.map((file) => file.path));
  const canReuseBranchContent = !(prRow?.targets ?? []).some((target) => {
    const hash = target.indexOf("#");
    return hash > 0 && !plannedPaths.has(target.slice(0, hash));
  });
  const prBaseSha = prRow?.baseSha ?? null;
  const sameBase =
    recovered ||
    prRow?.state !== "OPEN" ||
    (prBaseSha !== null ? prBaseSha === baseCommitSha : !remoteConflicted);
  if (
    state.status === "owned" &&
    canReuseBranchContent &&
    sameBase &&
    (await github.treeHasContent(octokit, repo.owner, repo.name, state.headSha, files))
  ) {
    return { status: "ok", headSha: state.headSha, recovered, committed: recovered };
  }
  let commit: Awaited<ReturnType<NonNullable<DepsUpdateDeps["github"]>["commitFiles"]>>;
  try {
    commit = await github.commitFiles(octokit, {
      owner: repo.owner,
      repo: repo.name,
      baseSha: baseCommitSha,
      branch,
      files,
      message,
      force: state.status === "owned",
      onPrepared: async (commitSha) => {
        const previousHeadSha = state.status === "owned" ? state.headSha : null;
        await deps.prisma.dependencyBranchWriteIntent.upsert({
          where: intentWhere,
          create: { projectId: project.id, groupKey, commitSha, previousHeadSha },
          update: { commitSha, previousHeadSha },
          select: { projectId: true },
        });
        if (state.status === "owned") {
          const recheck = await github.inspectBranch(
            octokit,
            repo.owner,
            repo.name,
            branch,
            state.headSha,
          );
          if (
            recheck.status === "edited" &&
            recheck.headSha !== state.headSha &&
            recheck.headSha !== intent?.previousHeadSha
          ) {
            throw new BranchEditedDuringWriteError();
          }
        }
      },
    });
  } catch (error) {
    if (error instanceof BranchEditedDuringWriteError) {
      if (!prRow || prRow.state === "MERGED" || prRow.state === "CLOSED") {
        await deps.prisma.dependencyBranchWriteIntent.deleteMany({
          where: { projectId: project.id, groupKey },
        });
        throw new RefusalError(
          `The branch ${branch} already exists and was not created by RepoPulse. Delete it to let RepoPulse open the pull request.`,
        );
      }
      return { status: "edited", outcome: await markEdited(deps, project, prRow, branch) };
    }
    throw error;
  }
  return { status: "ok", headSha: commit.commitSha, recovered, committed: true };
};

const toPrUpdate = (u: GroupItem): PrUpdate => ({
  ecosystem: u.ecosystem,
  name: u.name,
  manifestPath: u.manifestPath,
  fromVersion: u.selection.currentVersion,
  toVersion: u.selection.targetVersion,
  level: u.selection.level,
  releasedAt: u.selection.targetReleasedAt,
  sourceRepoUrl: u.sourceRepoUrl,
});

const persistPrRecord = async (params: {
  prisma: PrismaClient;
  project: ProjectRow;
  groupKey: string;
  branch: string;
  pr: { number: number; htmlUrl: string; created: boolean };
  prRow: PrRow;
  headSha: string;
  baseSha: string;
  baseFiles: string[];
  targets: string[];
  opened: boolean;
  unchangedPr: boolean;
  hasIntent: boolean;
  committed: boolean;
  notifyEvent: "opened" | "updated" | null;
  at: Date;
}): Promise<string> => {
  const {
    prisma,
    project,
    groupKey,
    branch,
    pr,
    prRow,
    headSha,
    baseSha,
    baseFiles,
    targets,
    opened,
    unchangedPr,
    hasIntent,
    committed,
    notifyEvent,
    at,
  } = params;
  if (unchangedPr && prRow && !hasIntent && !committed && notifyEvent === null) {
    return prRow.id;
  }
  return await prisma.$transaction(async (tx) => {
    let prId: string;
    if (unchangedPr && prRow) {
      prId = prRow.id;
    } else {
      const upsertedPr = await tx.dependencyPullRequest.upsert({
        where: { projectId_groupKey: { projectId: project.id, groupKey } },
        create: {
          projectId: project.id,
          groupKey,
          branch,
          number: pr.number,
          htmlUrl: pr.htmlUrl,
          state: "OPEN",
          headSha,
          baseSha,
          baseFiles,
          targets,
          openedAt: at,
        },
        update: {
          branch,
          number: pr.number,
          htmlUrl: pr.htmlUrl,
          state: "OPEN",
          headSha,
          baseSha,
          baseFiles,
          targets,
          closedAt: null,
          ...(opened || prRow?.number !== pr.number ? { openedAt: at } : {}),
        },
        select: { id: true },
      });
      prId = upsertedPr.id;
    }
    if (hasIntent || committed) {
      await tx.dependencyBranchWriteIntent.deleteMany({
        where: {
          projectId: project.id,
          groupKey,
          OR: [{ commitSha: headSha }, { previousHeadSha: headSha }],
        },
      });
    }
    if (notifyEvent !== null) {
      await enqueuePullRequestNotificationIntents(tx, project, prId, notifyEvent, headSha);
    }
    return prId;
  });
};

const finalizeUpdatePr = async (params: {
  job: Job<DepsUpdateJobData>;
  deps: DepsUpdateDeps;
  github: NonNullable<DepsUpdateDeps["github"]>;
  octokit: Octokit;
  project: ProjectRow;
  prRow: PrRow;
  repo: SnapshotResult["repository"];
  branch: string;
  headSha: string;
  baseSha: string;
  baseFiles: string[];
  recovered: boolean;
  committed: boolean;
  hasIntent: boolean;
  prefix: string;
  prUpdates: PrUpdate[];
  targets: string[];
  skipped: SkippedUpdate[];
  files: { path: string; content: string }[];
  includedCount: number;
  label: string;
  now: () => Date;
}): Promise<DepsUpdateOutcome> => {
  const {
    job,
    deps,
    github,
    octokit,
    project,
    prRow,
    repo,
    branch,
    headSha,
    baseSha,
    baseFiles,
    recovered,
    committed,
    hasIntent,
    prefix,
    prUpdates,
    targets,
    skipped,
    files,
    includedCount,
    label,
    now,
  } = params;
  const { prisma } = deps;
  const { groupKey } = job.data;

  // Step 7: the pull request. Omit the RepoPulse settings URL on public repos so the instance host/IP is not leaked.
  const projectUrl = repo.isPrivate
    ? `${deps.appBaseUrl ?? resolveAppBaseUrl()}/dependencies/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
    : null;
  const pr = await github.upsertPullRequest(octokit, {
    owner: repo.owner,
    repo: repo.name,
    head: branch,
    base: repo.defaultBranch,
    title: buildPrTitle(prefix, prUpdates),
    body: buildPrBody({ groupKey, updates: prUpdates, skipped, projectUrl }),
    existingNumber: prRow?.state === "OPEN" ? prRow.number : null,
  });

  // Step 8: persist, outbox, SSE, notify.
  const at = now();
  const opened = pr.created || (recovered && prRow?.state !== "OPEN");
  const unchangedPr =
    !committed &&
    !opened &&
    prRow?.state === "OPEN" &&
    prRow.headSha === headSha &&
    sameTargets(prRow.targets, targets);
  const previousTargets = prRow?.state === "OPEN" ? prRow.targets.toSorted().join("\n") : null;
  const newVersions = previousTargets !== targets.join("\n");
  const notifyEvent = opened ? "opened" : committed && newVersions ? "updated" : null;
  await persistPrRecord({
    prisma,
    project,
    groupKey,
    branch,
    pr,
    prRow,
    headSha,
    baseSha,
    baseFiles,
    targets,
    opened,
    unchangedPr,
    hasIntent,
    committed,
    notifyEvent,
    at,
  });
  if (notifyEvent !== null) {
    await flushOutboxBestEffort(prisma, deps.notifyQueue, {
      queue: DEPS_QUEUE_NAMES.update,
      projectId: project.id,
      fullName: project.fullName,
    });
  }
  await publish(deps.redis, project.userId, {
    type: "DEPS_PULL_REQUEST_UPDATED",
    projectId: project.id,
    fullName: project.fullName,
    groupKey,
    state: "OPEN",
    number: pr.number,
    htmlUrl: pr.htmlUrl,
  });

  let status: "OPENED" | "UPDATED" | "UNCHANGED" = "UNCHANGED";
  if (opened) {
    status = "OPENED";
  } else if (committed) {
    status = "UPDATED";
  }
  log.info(
    {
      queue: DEPS_QUEUE_NAMES.update,
      jobId: job.id,
      projectId: project.id,
      groupKey,
      prNumber: pr.number,
      status,
      files: files.length,
      updates: includedCount,
    },
    `${label}: PR #${pr.number} ${status.toLowerCase()} (${files.length} file(s), ${includedCount} update(s))`,
  );
  return { status, number: pr.number, headSha, files: files.map((f) => f.path) };
};

const reconcileRemoteClosedPr = async (params: {
  deps: DepsUpdateDeps;
  project: ProjectRow;
  prRow: NonNullable<PrRow>;
  merged: boolean;
  dismissUpdates: boolean;
  now: () => Date;
}): Promise<DepsUpdateOutcome> => {
  const { deps, project, prRow, merged, dismissUpdates, now } = params;
  const nextState = merged ? "MERGED" : "CLOSED";
  const changedCount = await deps.prisma.$transaction(async (tx) => {
    const changed = await tx.dependencyPullRequest.updateMany({
      where: { id: prRow.id, number: prRow.number, state: "OPEN" },
      data: { state: nextState, closedAt: prRow.closedAt ?? now() },
    });
    if (changed.count > 0) {
      if (dismissUpdates && !merged && prRow.targets.length > 0) {
        const manifests = await tx.dependencyManifest.findMany({
          where: { projectId: project.id },
          select: { id: true, path: true },
        });
        const manifestIdByPath = new Map(manifests.map((m) => [m.path, m.id]));
        const targetFilters = prRow.targets.flatMap((target) => {
          const parsed = parseTarget(target);
          const manifestId = parsed ? manifestIdByPath.get(parsed.manifestPath) : undefined;
          return parsed && manifestId !== undefined && manifestId.length > 0
            ? [{ manifestId, name: parsed.name, targetVersion: parsed.version }]
            : [];
        });
        if (targetFilters.length > 0) {
          await tx.dependencyUpdate.updateMany({
            where: { projectId: project.id, status: "OUTDATED", OR: targetFilters },
            data: { status: "DISMISSED" },
          });
        }
      }
      await tx.dependencyBranchWriteIntent.deleteMany({
        where: { projectId: project.id, groupKey: prRow.groupKey },
      });
    }
    return changed.count;
  });
  if (changedCount > 0) {
    await publish(deps.redis, project.userId, {
      type: "DEPS_PULL_REQUEST_UPDATED",
      projectId: project.id,
      fullName: project.fullName,
      groupKey: prRow.groupKey,
      state: nextState,
      number: prRow.number,
      htmlUrl: prRow.htmlUrl,
    });
  }
  return { status: nextState, number: prRow.number };
};

const runUpdate = async (
  job: Job<DepsUpdateJobData>,
  deps: DepsUpdateDeps,
  project: ProjectRow,
  prRow: PrRow,
  signal: AbortSignal | undefined,
  now: () => Date,
): Promise<DepsUpdateOutcome> => {
  const { prisma } = deps;
  const github = deps.github ?? defaultGitHubApi;
  const { groupKey } = job.data;
  const label = `${project.fullName} [${groupKey}]`;

  // Step 1: server-side checks, on every job.
  const accessCheck = await verifyUpdateAccess({ job, deps, github, project, prRow, now });
  if (accessCheck.status === "outcome") {
    return accessCheck.outcome;
  }
  const { octokit } = accessCheck;

  // Step 2: default-branch head + tree, the group recomputed from stored rows and fresh registry data.
  const { snapshot, baseCommitSha } = await loadUpdateSnapshot({
    deps,
    github,
    octokit,
    project,
    signal,
  });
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
  const analysis = await analyzeProject({
    entries: snapshot.entries,
    manifestPaths: project.manifestPaths,
    reader,
    lockCache: deps.lockCache ?? null,
  });

  const group = await planGroupUpdates({ deps, project, groupKey, analysis, signal, now });
  if (!group || group.updates.length === 0) {
    return await closeEmptyGroup(deps, github, octokit, project, prRow, now);
  }
  if (prRow?.state !== "OPEN" && !group.hasPrSlot) {
    return { status: "SKIPPED", reason: "NO_PR_SLOT" };
  }

  const groupManifests = [
    ...new Map(group.updates.map((u) => [u.manifest.detected.path, u.manifest])).values(),
  ];
  const capability = groupCapability(
    groupManifests.map((m) => m.detected),
    { lockfileRegeneration: deps.sandbox !== null },
  );
  if (!capability.canCreatePr) {
    throw new RefusalError(capability.reason ?? "This group cannot get an update pull request.");
  }

  // Steps 3–4: span edits (hashed requirements get every sha256 of the target), verified by the rewriters.
  const { changed, included, skipped } = await buildManifestEdits(reader, group.updates);
  if (included.length === 0) {
    return await closeEmptyGroup(deps, github, octokit, project, prRow, now);
  }

  // Step 5: lockfiles, regenerated in the sandbox and validated here.
  await regenerateLockfiles({
    job,
    deps,
    project,
    label,
    entries: snapshot.entries,
    reader,
    groupManifests,
    lockfiles: capability.lockfiles,
    included,
    changed,
    signal,
  });

  // Only files whose content differs from the default branch are committed (the bot writes only what it planned).
  const files = [...changed]
    .filter(([path, content]) => reader.sha(path) !== gitBlobSha(content))
    .map(([path, content]) => ({ path, content }))
    .toSorted((a, b) => (a.path < b.path ? -1 : 1));
  if (files.length === 0) {
    return await closeEmptyGroup(deps, github, octokit, project, prRow, now);
  }
  const baseFiles = files.map((file) => formatBaseFile(file.path, reader.sha(file.path)));

  const prUpdates = included.map(toPrUpdate);
  // Every planned target, including no-op ones, so the scan sees the PR as current.
  const targets = buildTargets(group.updates.map(toPrUpdate));
  const prefix = project.commitPrefix.replaceAll(/[\r\n]+/gu, " ");
  // Names stay verbatim (`@types/node`): commit messages and PR titles don't notify; the PR body uses code spans.
  const message = buildCommitMessage(prefix, prUpdates);

  // Step 6: re-read PR state before touching the branch so in-flight closes/merges/edits aren't overwritten.
  const freshPrRow = await prisma.dependencyPullRequest.findUnique({
    where: { projectId_groupKey: { projectId: project.id, groupKey } },
  });
  if (
    prRow?.state === "OPEN" &&
    freshPrRow !== null &&
    (freshPrRow.state === "CLOSED" ||
      freshPrRow.state === "MERGED" ||
      freshPrRow.state === "EDITED")
  ) {
    return { status: "NOTHING_TO_DO" };
  }
  const effectivePrRow = freshPrRow;
  let remoteConflicted = false;
  if (effectivePrRow?.state === "OPEN") {
    const prState = await github.getPullRequestState(
      octokit,
      repo.owner,
      repo.name,
      effectivePrRow.number,
    );
    if (prState !== null && prState.state === "closed") {
      return await reconcileRemoteClosedPr({
        deps,
        project,
        prRow: effectivePrRow,
        merged: prState.merged,
        dismissUpdates: true,
        now,
      });
    }
    remoteConflicted = prState?.conflicted === true;
  }

  // Step 6b: the bot branch.
  const branch = depsBranchName(groupKey);
  const intent = await prisma.dependencyBranchWriteIntent.findUnique({
    where: { projectId_groupKey: { projectId: project.id, groupKey } },
  });
  const branchResult = await ensureBotBranchCommit({
    deps,
    github,
    octokit,
    project,
    prRow: effectivePrRow,
    repo,
    baseCommitSha,
    remoteConflicted,
    branch,
    files,
    message,
    intent,
  });
  if (branchResult.status === "edited") {
    return branchResult.outcome;
  }

  return await finalizeUpdatePr({
    job,
    deps,
    github,
    octokit,
    project,
    prRow: effectivePrRow,
    repo,
    branch,
    headSha: branchResult.headSha,
    baseSha: baseCommitSha,
    baseFiles,
    recovered: branchResult.recovered,
    committed: branchResult.committed,
    hasIntent: Boolean(intent),
    prefix,
    prUpdates,
    targets,
    skipped,
    files,
    includedCount: included.length,
    label,
    now,
  });
};

/** Someone else pushed to the bot branch: `EDITED` (notified once), and the bot never touches the PR again. */
const markEdited = async (
  deps: DepsUpdateDeps,
  project: ProjectRow,
  prRow: NonNullable<PrRow>,
  branch: string,
): Promise<DepsUpdateOutcome> => {
  if (prRow.state === "OPEN") {
    const changedCount = await deps.prisma.$transaction(async (tx) => {
      const changed = await tx.dependencyPullRequest.updateMany({
        where: { id: prRow.id, number: prRow.number, state: "OPEN" },
        data: { state: "EDITED" },
      });
      if (changed.count > 0) {
        await tx.dependencyBranchWriteIntent.deleteMany({
          where: { projectId: project.id, groupKey: prRow.groupKey },
        });
        await enqueuePullRequestNotificationIntents(
          tx,
          project,
          prRow.id,
          "edited",
          `edited-${prRow.number}`,
        );
      }
      return changed.count;
    });
    if (changedCount > 0) {
      await flushOutboxBestEffort(deps.prisma, deps.notifyQueue, {
        queue: DEPS_QUEUE_NAMES.update,
        projectId: project.id,
        fullName: project.fullName,
      });
      await publish(deps.redis, project.userId, {
        type: "DEPS_PULL_REQUEST_UPDATED",
        projectId: project.id,
        fullName: project.fullName,
        groupKey: prRow.groupKey,
        state: "EDITED",
        number: prRow.number,
        htmlUrl: prRow.htmlUrl,
      });
    }
  }
  log.info(
    {
      queue: DEPS_QUEUE_NAMES.update,
      projectId: project.id,
      groupKey: prRow.groupKey,
      prNumber: prRow.number,
      branch,
    },
    `${project.fullName} [${prRow.groupKey}]: someone else pushed to ${branch}; hands off`,
  );
  return { status: "EDITED", number: prRow.number };
};

/**
 * Empty group: close the open PR with a comment (`CLOSED`), or do nothing when there is none. A PR whose branch
 * someone else pushed to is left open and flagged `EDITED` instead (hands off).
 */
const closeEmptyGroup = async (
  deps: DepsUpdateDeps,
  github: NonNullable<DepsUpdateDeps["github"]>,
  octokit: Octokit,
  project: ProjectRow,
  prRow: PrRow,
  now: () => Date,
): Promise<DepsUpdateOutcome> => {
  if (prRow?.state !== "OPEN") {
    return { status: "NOTHING_TO_DO" };
  }
  const prState = await github.getPullRequestState(
    octokit,
    project.owner,
    project.name,
    prRow.number,
  );
  if (prState !== null && prState.state === "closed") {
    return await reconcileRemoteClosedPr({
      deps,
      project,
      prRow,
      merged: prState.merged,
      dismissUpdates: true,
      now,
    });
  }
  const intent = await deps.prisma.dependencyBranchWriteIntent.findUnique({
    where: { projectId_groupKey: { projectId: project.id, groupKey: prRow.groupKey } },
  });
  const branch = await github.inspectBranch(
    octokit,
    project.owner,
    project.name,
    prRow.branch,
    intent?.commitSha ?? prRow.headSha,
  );
  if (
    branch.status === "edited" &&
    branch.headSha !== prRow.headSha &&
    branch.headSha !== intent?.previousHeadSha
  ) {
    return await markEdited(deps, project, prRow, prRow.branch);
  }
  await github.closePullRequest(octokit, {
    owner: project.owner,
    repo: project.name,
    number: prRow.number,
    comment: EMPTY_GROUP_COMMENT,
  });
  const changedCount = await deps.prisma.$transaction(async (tx) => {
    const changed = await tx.dependencyPullRequest.updateMany({
      where: { id: prRow.id, number: prRow.number, state: "OPEN" },
      data: { state: "CLOSED", closedAt: now() },
    });
    if (changed.count > 0) {
      await tx.dependencyBranchWriteIntent.deleteMany({
        where: { projectId: project.id, groupKey: prRow.groupKey },
      });
    }
    return changed.count;
  });
  if (changedCount > 0) {
    await publish(deps.redis, project.userId, {
      type: "DEPS_PULL_REQUEST_UPDATED",
      projectId: project.id,
      fullName: project.fullName,
      groupKey: prRow.groupKey,
      state: "CLOSED",
      number: prRow.number,
      htmlUrl: prRow.htmlUrl,
    });
  }
  log.info(
    {
      queue: DEPS_QUEUE_NAMES.update,
      projectId: project.id,
      groupKey: prRow.groupKey,
      prNumber: prRow.number,
    },
    `${project.fullName} [${prRow.groupKey}]: group is empty; closed PR #${prRow.number}`,
  );
  return { status: "CLOSED", number: prRow.number };
};
