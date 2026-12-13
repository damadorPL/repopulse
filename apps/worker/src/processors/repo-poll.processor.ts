import { Worker } from "bullmq";
import type { Job, Queue } from "bullmq";

import type { PrismaClient } from "@repopulse/db";
import {
  GitHubRateLimitError,
  GitHubRepositoryNotFoundError,
  isGitHubHttpError,
  pollRepoReleases,
} from "@repopulse/github";
import type {
  compareCommits,
  fetchCommitDetail,
  fetchCommitsForPath,
  fetchRecentTags,
  MappedRelease,
} from "@repopulse/github";
import { publishUserEvent, QUEUE_NAMES, rateLimitDelayMs } from "@repopulse/queue";
import type { NotificationJobData, RealtimeEvent, Redis, RepoPollJobData } from "@repopulse/queue";

import { createLogger } from "../logger.js";
import {
  flushReleaseNotificationOutbox,
  storeReleaseNotificationIntents,
} from "../release-notification-outbox.js";
import { createUserReleaseStatesInBatches } from "./batch-db.js";
import {
  EMPTY_FAN_OUT_PLAN,
  mergeFanOutPlans,
  planFanOut,
  selectFreshReleases,
} from "./fan-out.js";
import type { FanOutPlan, StoredRelease } from "./fan-out.js";
import { tokenCandidates } from "./github-tokens.js";
import type { TokenCandidate } from "./github-tokens.js";
import { pollRepoPaths } from "./repo-paths.js";
import type { PathStepCounts, PathStepResult } from "./repo-paths.js";
import {
  loadSubscribers,
  pollRepoTags,
  STORED_RELEASE_SELECT,
  tracksReleases,
  tracksTags,
} from "./repo-tags.js";
import type { SubscriberWithMode, TagStepResult } from "./repo-tags.js";

const log = createLogger("repo-poll");

/** Consecutive failures after which a repository is flagged `ERROR`. */
export const MAX_ERROR_COUNT = 5;
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Outcomes of the tag step ("Releases + tags" subscribers) and the path step ("Files /
 * folders" subscribers), each present only when it ran.
 */
interface TagOutcome {
  tags?: { received: number; stored: number; fresh: number };
  paths?: PathStepCounts;
}

export type RepoPollOutcome =
  | { status: "SKIPPED"; reason: "REPOSITORY_GONE" | "NO_SUBSCRIBERS" }
  | ({ status: "NOT_MODIFIED" } & TagOutcome)
  | ({
      status: "UPDATED";
      received: number;
      stored: number;
      promoted: number;
      fresh: number;
      notifications: number;
    } & TagOutcome)
  | { status: "NOT_FOUND"; errorCount: number };

export interface RepoPollDeps {
  prisma: PrismaClient;
  redis: Pick<Redis, "publish"> & Partial<Pick<Redis, "get" | "set">>;
  repoPollQueue: Pick<Queue<RepoPollJobData>, "rateLimit">;
  notificationQueue: Pick<Queue<NotificationJobData>, "addBulk">;
  poll?: typeof pollRepoReleases;
  fetchTags?: typeof fetchRecentTags;
  compare?: typeof compareCommits;
  fetchPathCommits?: typeof fetchCommitsForPath;
  fetchCommitDetail?: typeof fetchCommitDetail;
  now?: () => Date;
}

interface PollTarget {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  htmlUrl: string;
  lastEtag: string | null;
}

/** Polls with each candidate token in turn, moving on only when GitHub rejects the token (401). */
const pollWithFallback = async (
  repo: PollTarget,
  candidates: TokenCandidate[],
  poll: typeof pollRepoReleases,
  signal: AbortSignal,
) => {
  for (const [index, candidate] of candidates.entries()) {
    try {
      return await poll({
        owner: repo.owner,
        name: repo.name,
        lastEtag: repo.lastEtag,
        ...(candidate.token === undefined ? {} : { accessToken: candidate.token }),
        signal,
      });
    } catch (error) {
      if (isGitHubHttpError(error) && error.status === 401 && index < candidates.length - 1) {
        log.warn(
          `${repo.fullName}: token of user ${candidate.userId} was rejected (401); trying the next one`,
        );
        continue;
      }
      throw error;
    }
  }
  throw new Error("unreachable: the anonymous candidate always returns or throws");
};

/**
 * Inserts the releases not yet in PostgreSQL and fans the genuinely new ones out as unread
 * `UserReleaseState`s in one transaction.
 *
 * A release whose tag is already stored as a tag row ("Releases + tags") **promotes**
 * that row in place instead of adding a second entry: `TAGS_AND_COMMITS` subscribers keep their
 * read state and get no second notification; only `RELEASES` subscribers receive it as new.
 */
const storeAndFanOut = async (
  prisma: PrismaClient,
  repositoryId: string,
  releases: MappedRelease[],
  onSubscribersLoaded?: (subscribers: SubscriberWithMode[]) => void,
): Promise<{ stored: number; promoted: number; fresh: number; plan: FanOutPlan }> =>
  await prisma.$transaction(async (tx) => {
    // Tag rows are dated by their commit, so only GitHub Releases define what counts as new here.
    const newestKnown = await tx.release.findFirst({
      where: { repositoryId, source: "RELEASE" },
      orderBy: { publishedAt: "desc" },
      select: { publishedAt: true },
    });

    const existing =
      releases.length > 0
        ? await tx.release.findMany({
            where: {
              repositoryId,
              githubReleaseId: { in: releases.map((r) => r.githubReleaseId) },
            },
            select: { githubReleaseId: true },
          })
        : [];
    const known = new Set(existing.map((r) => r.githubReleaseId));
    const missing = releases.filter((r) => !known.has(r.githubReleaseId));

    const sameTag =
      missing.length > 0
        ? await tx.release.findMany({
            where: {
              repositoryId,
              source: { in: ["RELEASE", "TAG"] },
              tagName: { in: missing.map((r) => r.tagName) },
            },
            select: { id: true, tagName: true, source: true },
          })
        : [];
    const tagRowByName = new Map(
      sameTag.filter((r) => r.source === "TAG").map((r) => [r.tagName, r.id]),
    );
    // A GitHub Release already stored under this tag name (e.g. deleted and re-created): keep the stored one.
    const releaseTagNames = new Set(
      sameTag.filter((r) => r.source === "RELEASE").map((r) => r.tagName),
    );
    const toInsert = missing.filter(
      (r) => !tagRowByName.has(r.tagName) && !releaseTagNames.has(r.tagName),
    );
    const seenPromoteTags = new Set<string>();
    const toPromote: { release: MappedRelease; tagRowId: string }[] = [];
    for (const release of missing) {
      if (releaseTagNames.has(release.tagName) || seenPromoteTags.has(release.tagName)) {
        continue;
      }
      const tagRowId = tagRowByName.get(release.tagName);
      if (tagRowId !== undefined) {
        seenPromoteTags.add(release.tagName);
        toPromote.push({ release, tagRowId });
      }
    }

    const insertData = [];
    for (const release of toInsert) {
      insertData.push({ ...release, repositoryId });
    }
    const created =
      insertData.length > 0
        ? await tx.release.createManyAndReturn({
            data: insertData,
            // A concurrent addRepositoryAction may insert the same rows.
            skipDuplicates: true,
            select: STORED_RELEASE_SELECT,
          })
        : [];
    const promoted: StoredRelease[] = [];
    for (const { release, tagRowId } of toPromote) {
      const { count } = await tx.release.updateMany({
        where: { id: tagRowId, source: "TAG" },
        data: { ...release, source: "RELEASE", tagSha: null },
      });
      if (count > 0) {
        const row = await tx.release.findUnique({
          where: { id: tagRowId },
          select: STORED_RELEASE_SELECT,
        });
        if (row) {
          promoted.push(row);
        }
      }
    }

    const newestKnownAt = newestKnown?.publishedAt ?? null;
    const fresh = selectFreshReleases(created, newestKnownAt);
    const freshPromoted = selectFreshReleases(promoted, newestKnownAt);
    let plan = EMPTY_FAN_OUT_PLAN;

    if (fresh.length > 0 || freshPromoted.length > 0) {
      // Paths-only subscribers (`trackMode: NONE`) never see GitHub Releases.
      const allSubscribers = await loadSubscribers(tx, repositoryId);
      onSubscribersLoaded?.(allSubscribers);
      const subscribers = allSubscribers.filter(tracksReleases);
      plan = mergeFanOutPlans(
        planFanOut(subscribers, fresh),
        // Tag-mode subscribers already received these as tags.
        planFanOut(
          subscribers.filter((s) => !tracksTags(s)),
          freshPromoted,
        ),
      );
      if (plan.states.length > 0) {
        await createUserReleaseStatesInBatches(
          tx,
          plan.states.map((state) => ({ ...state, isRead: false })),
        );
      }
      if (plan.notifications.length > 0) {
        await storeReleaseNotificationIntents(tx, repositoryId, plan.notifications);
      }
    }

    return {
      stored: created.length,
      promoted: promoted.length,
      fresh: fresh.length + freshPromoted.length,
      plan,
    };
  });

/**
 * Records a failed attempt. `lastPolledAt` marks the attempt, so neither the scheduler nor
 * "Sync now" hammers a failing repository. Only the last BullMQ attempt counts towards
 * `errorCount`; at {@link MAX_ERROR_COUNT} the repository is flagged `ERROR`.
 */
const recordFailure = async (
  prisma: PrismaClient,
  repositoryId: string,
  polledAt: Date,
  countIt: boolean,
): Promise<number> => {
  const increment = countIt ? 1 : 0;
  if (typeof prisma.$queryRaw === "function") {
    const rows = await prisma.$queryRaw<{ errorCount: number }[]>`
      UPDATE "Repository"
      SET "lastPolledAt" = ${polledAt}::timestamptz,
          "errorCount" = "errorCount" + ${increment},
          "pollStatus" = CASE
            WHEN "errorCount" + ${increment} >= ${MAX_ERROR_COUNT} THEN 'ERROR'::"PollStatus"
            ELSE 'IDLE'::"PollStatus"
          END
      WHERE "id" = ${repositoryId}
      RETURNING "errorCount"
    `;
    return rows[0]?.errorCount ?? 0;
  }

  const { errorCount } = await prisma.repository.update({
    where: { id: repositoryId },
    data: {
      lastPolledAt: polledAt,
      pollStatus: "IDLE",
      ...(countIt ? { errorCount: { increment: 1 } } : {}),
    },
    select: { errorCount: true },
  });
  if (errorCount >= MAX_ERROR_COUNT) {
    await prisma.repository.update({
      where: { id: repositoryId },
      data: { pollStatus: "ERROR" },
      select: { id: true },
    });
  }
  return errorCount;
};

/** Publishing is best effort: the data is committed, a missed live update is fixed by the next page load. */
const publish = async (
  redis: Pick<Redis, "publish">,
  userId: string,
  event: RealtimeEvent,
): Promise<void> => {
  try {
    await publishUserEvent(redis, userId, event);
  } catch (error) {
    log.error(
      {
        queue: QUEUE_NAMES.repoPoll,
        ...("repositoryId" in event ? { repositoryId: event.repositoryId } : {}),
        userId,
        eventType: event.type,
        err: error,
      },
      `could not publish ${event.type} to user ${userId}`,
    );
  }
};

const dispatchFanOut = async (
  deps: RepoPollDeps,
  repo: PollTarget,
  plan: FanOutPlan,
  jobId: string | undefined,
): Promise<void> => {
  await Promise.all(
    plan.deliveries.flatMap(({ userId, releases }) =>
      releases.map(async (release) => {
        await publish(deps.redis, userId, {
          type: "NEW_RELEASE",
          repositoryId: repo.id,
          repositoryName: repo.fullName,
          tagName: release.tagName,
          releaseId: release.id,
        });
      }),
    ),
  );

  if (plan.notifications.length === 0) {
    return;
  }
  try {
    await flushReleaseNotificationOutbox(deps.prisma, deps.notificationQueue);
  } catch (error) {
    // Outbox rows remain durable for the periodic recovery timer.
    log.error(
      {
        queue: QUEUE_NAMES.repoPoll,
        jobId,
        repositoryId: repo.id,
        repository: repo.fullName,
        count: plan.notifications.length,
        err: error,
      },
      `${repo.fullName}: could not flush ${plan.notifications.length} notification job(s)`,
    );
  }
};

const quota = (remaining: number | null): string =>
  remaining === null ? "" : `, quota left ${remaining}`;

const arraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const loadNewestBefore = async (
  prisma: PrismaClient,
  repositoryId: string,
): Promise<Date | null> => {
  // Two separate 1-row seeks hit Release_repositoryId_source_publishedAt_idx directly.
  const [latestRelease, latestTag] = await Promise.all([
    prisma.release.findFirst({
      where: { repositoryId, source: "RELEASE" },
      orderBy: { publishedAt: "desc" },
      select: { publishedAt: true },
    }),
    prisma.release.findFirst({
      where: { repositoryId, source: "TAG" },
      orderBy: { publishedAt: "desc" },
      select: { publishedAt: true },
    }),
  ]);
  if (!latestRelease) {
    return latestTag?.publishedAt ?? null;
  }
  if (!latestTag) {
    return latestRelease.publishedAt;
  }
  return latestRelease.publishedAt >= latestTag.publishedAt
    ? latestRelease.publishedAt
    : latestTag.publishedAt;
};

const resolveNextPolledPaths = (
  pathStep: PathStepResult | null,
  withPaths: boolean,
  polledPaths: readonly string[],
): string[] | undefined => {
  // Nobody watches paths any more: forget them, so a path watched again later is imported quietly
  // instead of notifying its subscriber about everything committed in between.
  if (pathStep) {
    return arraysEqual(pathStep.polledPaths, polledPaths) ? undefined : pathStep.polledPaths;
  }
  if (!withPaths && polledPaths.length > 0) {
    return [];
  }
  return undefined;
};

const handlePollError = async (params: {
  error: unknown;
  prisma: PrismaClient;
  repo: PollTarget;
  ctx: { queue: string; jobId: string | undefined; repositoryId: string };
  job: Job<RepoPollJobData>;
  deps: RepoPollDeps;
  now: () => Date;
  syncFailed: (reason: "NOT_FOUND" | "RATE_LIMITED" | "ERROR", message: string) => Promise<void>;
}): Promise<RepoPollOutcome> => {
  const { error, prisma, repo, ctx, job, deps, now, syncFailed } = params;
  if (error instanceof GitHubRateLimitError) {
    const delayMs = rateLimitDelayMs(error.resetAt, now());
    await prisma.repository.update({
      where: { id: repo.id },
      data: { pollStatus: "IDLE" },
      select: { id: true },
    });
    // Pause the whole queue until the quota resets; the job goes back to waiting
    // without consuming an attempt.
    await deps.repoPollQueue.rateLimit(delayMs);
    log.warn(
      { ...ctx, repository: repo.fullName, delayMs },
      `${repo.fullName}: GitHub rate limit exceeded; pausing repo-poll for ${Math.ceil(delayMs / 1000)}s`,
    );
    await syncFailed(
      "RATE_LIMITED",
      `GitHub rate limit reached. The sync resumes in about ${Math.ceil(delayMs / 60_000)} min.`,
    );
    // oxlint-disable-next-line unicorn/throw-new-error -- BullMQ Worker.RateLimitError() is a static factory, not a constructor.
    throw Worker.RateLimitError();
  }

  if (error instanceof GitHubRepositoryNotFoundError) {
    // Retrying within this job is pointless; the counter spans scheduler ticks instead.
    const errorCount = await recordFailure(prisma, repo.id, now(), true);
    log.warn(
      { ...ctx, repository: repo.fullName, errorCount },
      `${repo.fullName}: HTTP 404 Not Found (errorCount ${errorCount}/${MAX_ERROR_COUNT})`,
    );
    await syncFailed(
      "NOT_FOUND",
      `${repo.fullName} was not found on GitHub. It may have been renamed, deleted or made private.`,
    );
    return { status: "NOT_FOUND", errorCount };
  }

  // Network errors, timeouts, 5xx: BullMQ retries with exponential backoff.
  const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  await recordFailure(prisma, repo.id, now(), finalAttempt).catch((error_: unknown) => {
    log.error(
      { ...ctx, repository: repo.fullName, err: error_ },
      `${repo.fullName}: could not record the failure`,
    );
  });
  if (finalAttempt) {
    await syncFailed(
      "ERROR",
      `Could not sync ${repo.fullName}. It will be retried on the next scheduled poll.`,
    );
  }
  throw error;
};

const buildPollOutcome = (params: {
  pollResult: Awaited<ReturnType<typeof pollWithFallback>>;
  releaseStep: Awaited<ReturnType<typeof storeAndFanOut>> | null;
  tagStep: TagStepResult | null;
  pathStep: PathStepResult | null;
  notificationsCount: number;
}): RepoPollOutcome => {
  const { pollResult, releaseStep, tagStep, pathStep, notificationsCount } = params;
  const tags = tagStep
    ? { tags: { received: tagStep.received, stored: tagStep.stored, fresh: tagStep.fresh } }
    : {};
  const stepOutcomes: TagOutcome = { ...tags, ...(pathStep ? { paths: pathStep.counts } : {}) };
  if (!releaseStep) {
    return { status: "NOT_MODIFIED", ...stepOutcomes };
  }
  const { stored, promoted, fresh } = releaseStep;
  return {
    status: "UPDATED",
    received: pollResult.releases.length,
    stored,
    promoted,
    fresh,
    notifications: notificationsCount,
    ...stepOutcomes,
  };
};

const finalizePoll = async (params: {
  deps: RepoPollDeps;
  repo: PollTarget;
  polledPaths: string[];
  withPaths: boolean;
  releasePolledAt: Date;
  pollResult: Awaited<ReturnType<typeof pollWithFallback>>;
  releaseStep: Awaited<ReturnType<typeof storeAndFanOut>> | null;
  tagStep: TagStepResult | null;
  pathStep: PathStepResult | null;
  jobId: string | undefined;
  requestedByUserId: string | undefined;
  notifyRequester: (event: RealtimeEvent) => Promise<void>;
}): Promise<RepoPollOutcome> => {
  const {
    deps,
    repo,
    polledPaths,
    withPaths,
    releasePolledAt,
    pollResult,
    releaseStep,
    tagStep,
    pathStep,
    jobId,
    requestedByUserId,
    notifyRequester,
  } = params;
  const nextPolledPaths = resolveNextPolledPaths(pathStep, withPaths, polledPaths);

  await deps.prisma.repository.update({
    where: { id: repo.id },
    data: {
      pollStatus: "IDLE",
      errorCount: 0,
      lastPolledAt: releasePolledAt,
      ...(pollResult.status === "UPDATED" ? { lastEtag: pollResult.etag } : {}),
      ...(tagStep ? { lastTagsPolledAt: tagStep.polledAt } : {}),
      ...(pathStep ? { lastPathsPolledAt: pathStep.polledAt } : {}),
      ...(nextPolledPaths === undefined ? {} : { polledPaths: nextPolledPaths }),
    },
    select: { id: true },
  });

  const plan = mergeFanOutPlans(
    releaseStep?.plan ?? EMPTY_FAN_OUT_PLAN,
    tagStep?.plan ?? EMPTY_FAN_OUT_PLAN,
    pathStep?.plan ?? EMPTY_FAN_OUT_PLAN,
  );
  await dispatchFanOut(deps, repo, plan, jobId);
  const hasStepUpdates = (tagStep?.stored ?? 0) > 0 || (pathStep?.counts.stored ?? 0) > 0;
  await notifyRequester({
    type: "SYNC_COMPLETED",
    repositoryId: repo.id,
    repositoryName: repo.fullName,
    result: releaseStep !== null || hasStepUpdates ? "UPDATED" : "NOT_MODIFIED",
    newReleases: plan.deliveries.find((d) => d.userId === requestedByUserId)?.releases.length ?? 0,
  });

  return buildPollOutcome({
    pollResult,
    releaseStep,
    tagStep,
    pathStep,
    notificationsCount: plan.notifications.length,
  });
};

/**
 * `repo-poll` job: conditional (`If-None-Match`) poll of one repository, storage of new releases,
 * fan-out to subscribers, Pub/Sub events and notification jobs.
 */
export const processRepoPoll = async (
  job: Job<RepoPollJobData>,
  deps: RepoPollDeps,
  jobSignal?: AbortSignal,
): Promise<RepoPollOutcome> => {
  const { prisma } = deps;
  const now = () => deps.now?.() ?? new Date();
  const { repositoryId, requestedByUserId } = job.data;
  const ctx = { queue: QUEUE_NAMES.repoPoll, jobId: job.id, repositoryId };

  const row = await prisma.repository.findUnique({
    where: { id: repositoryId },
    select: {
      id: true,
      owner: true,
      name: true,
      fullName: true,
      htmlUrl: true,
      lastEtag: true,
      polledPaths: true,
      _count: { select: { subscriptions: true } },
      // A "Releases + tags" subscriber turns on the tag step, a "Files / folders" one the path step.
      subscriptions: {
        where: {
          OR: [
            { trackMode: "TAGS_AND_COMMITS" },
            { trackPaths: true, watchedPaths: { isEmpty: false } },
          ],
        },
        select: { trackMode: true, trackPaths: true },
      },
    },
  });
  if (!row) {
    return { status: "SKIPPED", reason: "REPOSITORY_GONE" };
  }
  // The last subscriber left between enqueue and processing.
  if (row._count.subscriptions === 0) {
    return { status: "SKIPPED", reason: "NO_SUBSCRIBERS" };
  }
  const {
    _count,
    subscriptions: modeSubscribers,
    polledPaths,
    ...repo
  } = row satisfies PollTarget & object;
  const withTags = modeSubscribers.some((s) => s.trackMode === "TAGS_AND_COMMITS");
  const withPaths = modeSubscribers.some((s) => s.trackPaths);

  const notifyRequester = async (event: RealtimeEvent) => {
    if (requestedByUserId !== undefined && requestedByUserId !== "") {
      await publish(deps.redis, requestedByUserId, event);
    }
  };
  const syncFailed = async (reason: "NOT_FOUND" | "RATE_LIMITED" | "ERROR", message: string) => {
    await notifyRequester({
      type: "SYNC_FAILED",
      repositoryId,
      repositoryName: repo.fullName,
      reason,
      message,
    });
  };

  await prisma.repository.update({
    where: { id: repositoryId },
    data: { pollStatus: "POLLING" },
    select: { id: true },
  });

  try {
    const timeout = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
    const signal = jobSignal ? AbortSignal.any([jobSignal, timeout]) : timeout;
    const candidates = await tokenCandidates(prisma, repositoryId, requestedByUserId);
    // Tags are new when newer than every release or tag row stored before this poll. Commit rows
    // are far more frequent and would push genuinely new tags into read history.
    const newestBefore = withTags ? await loadNewestBefore(prisma, repositoryId) : null;
    const result = await pollWithFallback(repo, candidates, deps.poll ?? pollRepoReleases, signal);

    let cachedSubscribersPromise: Promise<SubscriberWithMode[]> | null = null;
    const getSubscribers = async () => {
      cachedSubscribersPromise ??= loadSubscribers(prisma, repositoryId);
      return await cachedSubscribersPromise;
    };

    const releasePolledAt = now();
    let releaseStep: Awaited<ReturnType<typeof storeAndFanOut>> | null = null;
    if (result.status === "NOT_MODIFIED") {
      log.info(
        { ...ctx, repository: repo.fullName, rateLimitRemaining: result.rateLimitRemaining },
        `${repo.fullName}: HTTP 304 Not Modified${quota(result.rateLimitRemaining)}`,
      );
    } else {
      releaseStep = await storeAndFanOut(prisma, repositoryId, result.releases, (subs) => {
        cachedSubscribersPromise = Promise.resolve(subs);
      });
      log.info(
        {
          ...ctx,
          repository: repo.fullName,
          received: result.releases.length,
          stored: releaseStep.stored,
          promoted: releaseStep.promoted,
          fresh: releaseStep.fresh,
          deliveries: releaseStep.plan.deliveries.length,
          rateLimitRemaining: result.rateLimitRemaining,
        },
        `${repo.fullName}: HTTP 200 OK, ${result.releases.length} releases received, ${releaseStep.stored} stored, ` +
          `${releaseStep.promoted} promoted from tags, ${releaseStep.fresh} new, ` +
          `fanned out to ${releaseStep.plan.deliveries.length} user(s)${quota(result.rateLimitRemaining)}`,
      );
    }

    // After the release step, so a tag whose Release arrived in this poll is not stored twice.
    // Tag and path steps operate on disjoint Release sources and Repository columns, so run concurrently.
    const [tagStep, pathStep]: [TagStepResult | null, PathStepResult | null] = await Promise.all([
      withTags
        ? pollRepoTags(
            { prisma, fetchTags: deps.fetchTags, compare: deps.compare, now },
            repo,
            candidates,
            newestBefore,
            signal,
            getSubscribers,
          )
        : Promise.resolve(null),
      withPaths
        ? pollRepoPaths(
            {
              prisma,
              redis: deps.redis,
              fetchCommits: deps.fetchPathCommits,
              fetchDetail: deps.fetchCommitDetail,
              now,
            },
            { ...repo, polledPaths },
            candidates,
            signal,
            getSubscribers,
          )
        : Promise.resolve(null),
    ]);

    return await finalizePoll({
      deps,
      repo,
      polledPaths,
      withPaths,
      releasePolledAt,
      pollResult: result,
      releaseStep,
      tagStep,
      pathStep,
      jobId: job.id,
      requestedByUserId,
      notifyRequester,
    });
  } catch (error) {
    return await handlePollError({ error, prisma, repo, ctx, job, deps, now, syncFailed });
  }
};
