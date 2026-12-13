import { DelayedError } from "bullmq";
import type { Job } from "bullmq";

import type { PrismaClient } from "@repopulse/db";
import {
  fetchReleasesPage,
  GitHubRateLimitError,
  GitHubRepositoryNotFoundError,
  isGitHubHttpError,
} from "@repopulse/github";
import type { FetchReleasesPageResult } from "@repopulse/github";
import {
  publishUserEvent,
  QUEUE_NAMES,
  rateLimitDelayMs,
  readBackfillConfig,
} from "@repopulse/queue";
import type { BackfillConfig, Redis, ReleaseBackfillJobData } from "@repopulse/queue";

import { createLogger } from "../logger.js";
import { effectiveTarget, maxAgeCutoff, planBackfillPage, targetStop } from "./backfill-plan.js";
import type { BackfillStop } from "./backfill-plan.js";
import { tokenCandidates } from "./github-tokens.js";
import type { TokenCandidate } from "./github-tokens.js";

const log = createLogger("release-backfill");

const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

export type ReleaseBackfillOutcome =
  | { status: "SKIPPED"; reason: "REPOSITORY_GONE" | "NO_SUBSCRIBERS" | "ALREADY_DONE" }
  | {
      status: "FINISHED";
      backfillStatus: BackfillStop["status"];
      reason: BackfillStop["reason"];
      added: number;
      pages: number;
    }
  | { status: "NOT_FOUND" };

export interface ReleaseBackfillDeps {
  prisma: PrismaClient;
  redis: Pick<Redis, "publish">;
  config?: BackfillConfig;
  fetchPage?: typeof fetchReleasesPage;
  now?: () => Date;
}

interface BackfillTarget {
  id: string;
  owner: string;
  name: string;
  fullName: string;
}

/** Fetches a page, moving on to the next candidate token only when GitHub rejects one (401). */
const fetchWithFallback = async (
  repo: BackfillTarget,
  page: number,
  candidates: TokenCandidate[],
  cursor: { index: number },
  fetchPage: typeof fetchReleasesPage,
  jobSignal: AbortSignal | undefined,
): Promise<FetchReleasesPageResult> => {
  for (;;) {
    const candidate = candidates[cursor.index];
    if (!candidate) {
      throw new Error("unreachable: candidates always ends with the anonymous entry");
    }
    const timeout = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
    const signal = jobSignal ? AbortSignal.any([jobSignal, timeout]) : timeout;
    try {
      return await fetchPage({
        owner: repo.owner,
        name: repo.name,
        page,
        ...(candidate.token === undefined ? {} : { accessToken: candidate.token }),
        signal,
      });
    } catch (error) {
      if (
        isGitHubHttpError(error) &&
        error.status === 401 &&
        cursor.index < candidates.length - 1
      ) {
        log.warn(
          {
            queue: QUEUE_NAMES.releaseBackfill,
            repositoryId: repo.id,
            repository: repo.fullName,
            userId: candidate.userId,
          },
          `${repo.fullName}: token of user ${candidate.userId} was rejected (401); trying the next one`,
        );
        cursor.index += 1;
        continue;
      }
      throw error;
    }
  }
};

/** Best effort, like repo-poll: the import is committed; a missed refresh is fixed by the next page load. */
const publishBackfilled = async (
  deps: ReleaseBackfillDeps,
  repo: BackfillTarget,
  added: number,
): Promise<void> => {
  const subscribers = await deps.prisma.userSubscription.findMany({
    where: { repositoryId: repo.id },
    select: { userId: true },
  });
  await Promise.all(
    subscribers.map(async ({ userId }) => {
      try {
        await publishUserEvent(deps.redis, userId, {
          type: "HISTORY_BACKFILLED",
          repositoryId: repo.id,
          repositoryName: repo.fullName,
          added,
        });
      } catch (error) {
        log.error(
          { queue: QUEUE_NAMES.releaseBackfill, repositoryId: repo.id, userId, err: error },
          `could not publish HISTORY_BACKFILLED to user ${userId}`,
        );
      }
    }),
  );
};

const storeBackfillPageReleases = async (
  prisma: PrismaClient,
  repositoryId: string,
  insert: FetchReleasesPageResult["releases"],
): Promise<number> => {
  if (insert.length === 0) {
    return 0;
  }
  const pageTagNames = [...new Set(insert.map((r) => r.tagName))];
  return await prisma.$transaction(async (tx) => {
    // A release whose tag is stored as a tag row promotes it in place (quietly: this is history).
    const sameTag = await tx.release.findMany({
      where: {
        repositoryId,
        source: { in: ["RELEASE", "TAG"] },
        tagName: { in: pageTagNames },
      },
      select: { id: true, tagName: true, source: true },
    });
    const tagRowByName = new Map(
      sameTag.filter((r) => r.source === "TAG").map((r) => [r.tagName, r.id]),
    );
    const releaseTagNames = new Set(
      sameTag.filter((r) => r.source === "RELEASE").map((r) => r.tagName),
    );

    const seenPromoteTags = new Set<string>();
    const toPromote: {
      release: FetchReleasesPageResult["releases"][number];
      tagRowId: string;
    }[] = [];
    const seenCreateTags = new Set<string>();
    const createData = [];

    for (const release of insert) {
      if (releaseTagNames.has(release.tagName)) {
        continue;
      }
      const tagRowId = tagRowByName.get(release.tagName);
      if (tagRowId !== undefined) {
        if (!seenPromoteTags.has(release.tagName)) {
          seenPromoteTags.add(release.tagName);
          toPromote.push({ release, tagRowId });
        }
        continue;
      }
      if (!seenCreateTags.has(release.tagName)) {
        seenCreateTags.add(release.tagName);
        createData.push({ ...release, repositoryId });
      }
    }

    let added = 0;
    for (const { release, tagRowId } of toPromote) {
      const { count } = await tx.release.updateMany({
        where: { id: tagRowId, source: "TAG" },
        data: { ...release, source: "RELEASE", tagSha: null },
      });
      added += count;
    }
    // Idempotent through the (repositoryId, githubReleaseId) unique key. No UserReleaseState rows.
    if (createData.length > 0) {
      const { count } = await tx.release.createMany({
        data: createData,
        skipDuplicates: true,
      });
      added += count;
    }
    return added;
  });
};

const handleBackfillError = async (params: {
  error: unknown;
  repo: BackfillTarget;
  ctx: { queue: string; jobId: string | undefined; repositoryId: string };
  job: Job<ReleaseBackfillJobData>;
  trigger: ReleaseBackfillJobData["trigger"];
  setStatus: (
    data: Parameters<PrismaClient["repository"]["update"]>[0]["data"],
  ) => Promise<unknown>;
  pauseUntil: (resetAt: Date | null, why: string) => Promise<never>;
}): Promise<ReleaseBackfillOutcome> => {
  const { error, repo, ctx, job, trigger, setStatus, pauseUntil } = params;
  if (error instanceof DelayedError) {
    throw error;
  }

  if (error instanceof GitHubRateLimitError) {
    return await pauseUntil(error.resetAt, "GitHub rate limit exceeded");
  }

  if (error instanceof GitHubRepositoryNotFoundError) {
    // Removal of vanished repositories is repo-poll's job (errorCount / ERROR).
    await setStatus({ backfillStatus: "ERROR" });
    log.warn(
      { ...ctx, repository: repo.fullName, trigger },
      `${repo.fullName}: HTTP 404 Not Found; backfill stopped (trigger ${trigger})`,
    );
    return { status: "NOT_FOUND" };
  }

  // Network errors, timeouts, 5xx: BullMQ retries with exponential backoff, resuming at backfillNextPage.
  const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  await setStatus({ backfillStatus: finalAttempt ? "ERROR" : "QUEUED" }).catch(
    (error_: unknown) => {
      log.error(
        { ...ctx, repository: repo.fullName, err: error_ },
        `${repo.fullName}: could not record the backfill failure`,
      );
    },
  );
  throw error;
};

/**
 * `release-backfill` job: pages through a repository's older releases (100 per page, newest first)
 * and stores them as history, until the repository holds `backfillTarget` releases, GitHub has no
 * more pages, or (automatic backfill only) releases get older than `RELEASE_BACKFILL_MAX_AGE_DAYS`.
 *
 * - History is stored **without** `UserReleaseState` rows, which by definition means read: it never
 *   touches unread counters and never notifies.
 * - Releases newer than the newest stored one are skipped: they are genuinely new and belong to
 *   repo-poll, which fans them out as unread.
 * - `backfillNextPage` is persisted after every page, so a restart or a rate-limit pause resumes there.
 * - Below `RELEASE_BACKFILL_MIN_QUOTA` remaining requests, or on a rate-limit response, the job moves
 *   itself to delayed until the quota resets, so the backfill never starves regular polling.
 */
export const processReleaseBackfill = async (
  job: Job<ReleaseBackfillJobData>,
  token: string | undefined,
  deps: ReleaseBackfillDeps,
  jobSignal?: AbortSignal,
): Promise<ReleaseBackfillOutcome> => {
  const { prisma } = deps;
  const config = deps.config ?? readBackfillConfig();
  const now = () => deps.now?.() ?? new Date();
  const fetchPage = deps.fetchPage ?? fetchReleasesPage;
  const { repositoryId, trigger } = job.data;
  const ctx = { queue: QUEUE_NAMES.releaseBackfill, jobId: job.id, repositoryId };

  const row = await prisma.repository.findUnique({
    where: { id: repositoryId },
    select: {
      id: true,
      owner: true,
      name: true,
      fullName: true,
      backfillStatus: true,
      backfillNextPage: true,
      backfilledAt: true,
      _count: { select: { subscriptions: true } },
    },
  });
  if (!row) {
    return { status: "SKIPPED", reason: "REPOSITORY_GONE" };
  }
  if (trigger === "sweep" && (row.backfillStatus === "DONE" || row.backfillStatus === "PARTIAL")) {
    return { status: "SKIPPED", reason: "ALREADY_DONE" };
  }
  const repo: BackfillTarget = row;
  const setStatus = async (data: Parameters<PrismaClient["repository"]["update"]>[0]["data"]) =>
    await prisma.repository.update({ where: { id: repositoryId }, data, select: { id: true } });

  if (row._count.subscriptions === 0) {
    // Nobody left to import for. The next "Add repository" re-queues it and resumes from backfillNextPage.
    await setStatus({ backfillStatus: "NONE" });
    return { status: "SKIPPED", reason: "NO_SUBSCRIBERS" };
  }

  // The first run applies RELEASE_BACKFILL_DEFAULT_TARGET; later runs keep the stored target, which
  // "Load older releases" may have raised.
  const firstRun = row.backfilledAt === null && row.backfillNextPage === null;
  await setStatus({
    backfillStatus: "RUNNING",
    ...(firstRun ? { backfillTarget: config.defaultTarget } : {}),
  });

  let page = row.backfillNextPage ?? 1;
  let added = 0;
  let pages = 0;

  const finish = async (
    stop: BackfillStop,
    nextPage: number | null,
  ): Promise<ReleaseBackfillOutcome> => {
    await setStatus({
      backfillStatus: stop.status,
      backfillNextPage: nextPage,
      backfilledAt: now(),
    });
    log.info(
      {
        ...ctx,
        repository: repo.fullName,
        status: stop.status,
        reason: stop.reason,
        added,
        pages,
        nextPage,
      },
      `${repo.fullName}: backfill ${stop.status} (${stop.reason}), ${added} releases imported over ${pages} page(s)${
        nextPage === null ? "" : `, resumes at page ${nextPage}`
      }`,
    );
    await publishBackfilled(deps, repo, added);
    return { status: "FINISHED", backfillStatus: stop.status, reason: stop.reason, added, pages };
  };

  /** Re-queues this same job (same jobId, no attempt used) until the quota resets, then exits. */
  const pauseUntil = async (resetAt: Date | null, why: string): Promise<never> => {
    const delayMs = rateLimitDelayMs(resetAt, now());
    await setStatus({ backfillStatus: "QUEUED", backfillNextPage: page });
    log.warn(
      { ...ctx, repository: repo.fullName, delayMs, page },
      `${repo.fullName}: ${why}; backfill paused for ${Math.ceil(delayMs / 1000)}s at page ${page}`,
    );
    await job.moveToDelayed(now().getTime() + delayMs, token);
    throw new DelayedError();
  };

  try {
    const [newest, initialStoredCount] = await Promise.all([
      prisma.release.findFirst({
        where: { repositoryId, source: "RELEASE" },
        orderBy: { publishedAt: "desc" },
        select: { publishedAt: true },
      }),
      // GitHub Releases only: tag rows ("Releases + tags") are not release history.
      prisma.release.count({ where: { repositoryId, source: "RELEASE" } }),
    ]);
    // Nothing stored means GitHub had no releases when the repository was added; anything
    // published since is new and arrives through repo-poll.
    if (!newest) {
      return await finish({ status: "DONE", reason: "COMPLETE" }, null);
    }

    let storedCount = initialStoredCount;
    const candidates = await tokenCandidates(prisma, repositoryId, undefined);
    const cursor = { index: 0 };

    for (;;) {
      // Re-read every page: "Load older releases" may raise the target while this job runs.
      const current = await prisma.repository.findUnique({
        where: { id: repositoryId },
        select: { backfillTarget: true },
      });

      const target = effectiveTarget(current?.backfillTarget ?? 0, config.hardCap);
      if (storedCount >= target) {
        return await finish(targetStop(target, config.hardCap), page);
      }

      const result = await fetchWithFallback(repo, page, candidates, cursor, fetchPage, jobSignal);
      pages += 1;

      const ids = result.releases.map((r) => r.githubReleaseId);
      const stored =
        ids.length > 0
          ? await prisma.release.findMany({
              where: { repositoryId, githubReleaseId: { in: ids } },
              select: { githubReleaseId: true },
            })
          : [];

      const plan = planBackfillPage({
        page,
        releases: result.releases,
        hasNextPage: result.hasNextPage,
        storedIds: new Set(
          stored.flatMap((r) => (r.githubReleaseId === null ? [] : [r.githubReleaseId])),
        ),
        storedCount,
        target,
        hardCap: config.hardCap,
        newestKnownAt: newest.publishedAt,
        cutoff: maxAgeCutoff(config, target, now()),
      });

      const insertedCount = await storeBackfillPageReleases(prisma, repositoryId, plan.insert);
      added += insertedCount;
      storedCount += insertedCount;

      if (plan.stop) {
        return await finish(plan.stop, plan.stop.reason === "COMPLETE" ? null : plan.nextPage);
      }

      page = plan.nextPage;
      await setStatus({ backfillNextPage: page });

      if (result.rateLimitRemaining !== null && result.rateLimitRemaining < config.minQuota) {
        await pauseUntil(
          result.rateLimitResetAt,
          `GitHub quota ${result.rateLimitRemaining} is below ${config.minQuota}`,
        );
      }
    }
  } catch (error) {
    return await handleBackfillError({ error, repo, ctx, job, trigger, setStatus, pauseUntil });
  }
};
