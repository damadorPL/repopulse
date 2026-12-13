import { createHash } from "node:crypto";

import type { PrismaClient } from "@repopulse/db";
import {
  fetchCommitDetail,
  fetchCommitsForPath,
  GitHubRateLimitError,
  INITIAL_RELEASES_LIMIT,
  isGitHubHttpError,
  mapPathCommit,
  normalizeWatchedPath,
} from "@repopulse/github";
import type { CommitDetail, MappedPathCommit, PathCommitSummary } from "@repopulse/github";
import type { Redis } from "@repopulse/queue";

import { createLogger } from "../logger.js";
import { storeReleaseNotificationIntents } from "../release-notification-outbox.js";
import { createUserReleaseStatesInBatches } from "./batch-db.js";
import { mapWithConcurrency } from "./concurrency.js";
import { mergeFanOutPlans, planFanOut } from "./fan-out.js";
import type { FanOutPlan, StoredRelease } from "./fan-out.js";
import type { TokenCandidate } from "./github-tokens.js";
import { loadSubscribers, STORED_RELEASE_SELECT } from "./repo-tags.js";
import type { SubscriberWithMode } from "./repo-tags.js";

const log = createLogger("repo-paths");

const GITHUB_REQUEST_TIMEOUT_MS = 30_000;
const PATH_POLL_CONCURRENCY = 4;
const PATH_ETAG_TTL_SECONDS = 7 * 24 * 3600;

const pathEtagKey = (repositoryId: string, path: string): string => {
  const digest = createHash("sha1").update(path).digest("hex");
  return `repo:path-etag:${repositoryId}:${digest}`;
};

export interface PathPollTarget {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  polledPaths?: string[];
}

export interface PathStepCounts {
  /** Distinct watched paths polled. */
  paths: number;
  /** Distinct commits returned for them. */
  received: number;
  stored: number;
  /** Commits fanned out as new (unread, SSE, notification rules), counted once. */
  fresh: number;
  /** Commits of newly watched paths imported as history (unread or read, no notification rules), counted once. */
  imported: number;
}

export interface PathStepResult {
  counts: PathStepCounts;
  polledAt: Date;
  polledPaths: string[];
  plan: FanOutPlan;
}

export interface PathStepDeps {
  prisma: PrismaClient;
  redis?: Partial<Pick<Redis, "get" | "set">> | undefined;
  fetchCommits?: typeof fetchCommitsForPath | undefined;
  fetchDetail?: typeof fetchCommitDetail | undefined;
  now?: (() => Date) | undefined;
}

type PathSubscriber = SubscriberWithMode & { watchedPaths: string[] };

/** Whether a subscriber has "Files / folders" on with at least one watched path (whatever its release mode). */
export const tracksPaths = (subscriber: SubscriberWithMode): boolean =>
  subscriber.trackPaths && subscriber.watchedPaths.length > 0;

/** Normalized, deduplicated watched paths (they are stored normalized; this guards old or hand-edited rows). */
const normalizedPaths = (paths: readonly string[]): string[] => [
  ...new Set(paths.map(normalizeWatchedPath).filter((path): path is string => path !== null)),
];

const requestSignal = (jobSignal: AbortSignal | undefined): AbortSignal => {
  const timeout = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
  return jobSignal ? AbortSignal.any([jobSignal, timeout]) : timeout;
};

const newestFirst = <T extends { publishedAt: Date }>(rows: readonly T[]): T[] =>
  rows.toSorted((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());

/** A commit returned by this poll, with the watched paths that returned it. */
interface PolledCommit {
  summary: PathCommitSummary;
  matchedBy: Set<string>;
}

/** A commit of this poll as stored in PostgreSQL. */
type StoredCommit = StoredRelease & { tagSha: string | null; changedPaths: string[] };

const STORED_COMMIT_SELECT = {
  ...STORED_RELEASE_SELECT,
  tagSha: true,
  changedPaths: true,
} as const;

/**
 * Per subscriber, which commits of this poll are new and which are the initial import of a newly
 * watched path. Pure, so it can be tested without a database.
 *
 * Only commits that one of the subscriber's own watched paths returned count (GitHub filtered
 * them by that path), so users watching different paths of one repository never see each other's
 * commits.
 *
 * - **Fresh**: inserted by this poll and returned by a path that was already polled before. That
 *   path's newest commits were all stored by the previous poll, so anything unknown is new on the
 *   default branch (also a merged branch whose commits carry older dates). These go through
 *   `planFanOut`: unread, SSE and notification rules, at most {@link INITIAL_RELEASES_LIMIT}.
 * - **Imported**: returned by a newly watched path (its first poll). The newest
 *   {@link INITIAL_RELEASES_LIMIT} become unread and the rest read, with SSE events but no
 *   notification rules: this is existing history, not news.
 */
export const planPathFanOut = (params: {
  subscribers: PathSubscriber[];
  commits: { stored: StoredCommit; matchedBy: ReadonlySet<string> }[];
  createdIds: ReadonlySet<string>;
  newlyAdded: ReadonlySet<string>;
  limit?: number;
}): {
  plan: FanOutPlan;
  readStates: { userId: string; releaseId: string }[];
  freshIds: Set<string>;
  importedIds: Set<string>;
} => {
  const { subscribers, commits, createdIds, newlyAdded, limit = INITIAL_RELEASES_LIMIT } = params;
  const plans: FanOutPlan[] = [];
  const readStates: { userId: string; releaseId: string }[] = [];
  const freshIds = new Set<string>();
  const importedIds = new Set<string>();

  for (const subscriber of subscribers) {
    const watched = new Set(subscriber.watchedPaths);
    const fresh: StoredRelease[] = [];
    const imported: StoredRelease[] = [];
    for (const { stored, matchedBy } of commits) {
      const own = matchedBy.intersection(watched);
      if (own.size === 0) {
        continue;
      }
      if (createdIds.has(stored.id) && !own.isSubsetOf(newlyAdded)) {
        fresh.push(stored);
      } else if (!own.isDisjointFrom(newlyAdded)) {
        imported.push(stored);
      }
    }

    const freshPlan = planFanOut([subscriber], newestFirst(fresh), limit);
    for (const { releaseId } of freshPlan.states) {
      freshIds.add(releaseId);
    }
    plans.push(freshPlan);

    const sorted = newestFirst(imported);
    const unread = sorted.slice(0, limit);
    for (const release of sorted) {
      importedIds.add(release.id);
    }
    if (unread.length > 0) {
      plans.push({
        states: unread.map((release) => ({ userId: subscriber.userId, releaseId: release.id })),
        deliveries: [{ userId: subscriber.userId, releases: unread }],
        notifications: [],
      });
    }
    readStates.push(
      ...sorted
        .slice(limit)
        .map((release) => ({ userId: subscriber.userId, releaseId: release.id })),
    );
  }
  return { plan: mergeFanOutPlans(...plans), readStates, freshIds, importedIds };
};

/** Tries each candidate token (anonymous last), moving on only on 401. Returns the index that worked. */
const withTokenFallback = async <T>(
  candidates: TokenCandidate[],
  start: number,
  request: (token: string | undefined) => Promise<T>,
): Promise<{ value: T; index: number }> => {
  for (let index = start; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate) {
      continue;
    }
    try {
      return { value: await request(candidate.token), index };
    } catch (error) {
      if (isGitHubHttpError(error) && error.status === 401 && index < candidates.length - 1) {
        continue;
      }
      throw error;
    }
  }
  throw new Error("no token candidates");
};

const loadCachedPathEtags = async (
  redis: PathStepDeps["redis"],
  repositoryId: string,
  paths: readonly string[],
  newlyAdded: ReadonlySet<string>,
): Promise<Map<string, string | null>> => {
  const etagByPath = new Map<string, string | null>();
  if (!redis?.get) {
    return etagByPath;
  }
  await Promise.all(
    paths.map(async (path) => {
      if (newlyAdded.has(path) || redis.get === undefined) {
        return;
      }
      try {
        const cached = await redis.get(pathEtagKey(repositoryId, path));
        if (cached !== null && cached !== "") {
          etagByPath.set(path, cached);
        }
      } catch {
        // Best-effort ETag lookup.
      }
    }),
  );
  return etagByPath;
};

const savePathEtags = async (
  redis: PathStepDeps["redis"],
  repositoryId: string,
  updatedEtags: readonly { path: string; etag: string }[],
): Promise<void> => {
  if (!redis?.set || updatedEtags.length === 0) {
    return;
  }
  await Promise.all(
    updatedEtags.map(async ({ path, etag }) => {
      try {
        await redis.set?.(pathEtagKey(repositoryId, path), etag, "EX", PATH_ETAG_TTL_SECONDS);
      } catch {
        // Best-effort ETag cache write.
      }
    }),
  );
};

const fetchUnknownCommitDetails = async (params: {
  unknownCommits: [string, PolledCommit][];
  repo: PathPollTarget;
  token: string | undefined;
  fetchDetail: typeof fetchCommitDetail;
  jobSignal: AbortSignal | undefined;
}): Promise<MappedPathCommit[]> => {
  const { unknownCommits, repo, token, fetchDetail, jobSignal } = params;
  return await mapWithConcurrency(
    unknownCommits,
    async ([sha, { summary, matchedBy }]) => {
      let detail: CommitDetail | null = null;
      try {
        detail = await fetchDetail({
          owner: repo.owner,
          name: repo.name,
          ref: sha,
          ...(token === undefined ? {} : { accessToken: token }),
          signal: requestSignal(jobSignal),
        });
      } catch (error) {
        if (error instanceof GitHubRateLimitError) {
          throw error;
        }
        log.warn(
          `${repo.fullName}: could not read the files of commit ${sha.slice(0, 7)}; storing it without them (${String(error)})`,
        );
      }
      return mapPathCommit(summary, detail, [...matchedBy].toSorted());
    },
    PATH_POLL_CONCURRENCY,
  );
};

const filterPathSubscribers = (allSubscribers: readonly SubscriberWithMode[]): PathSubscriber[] => {
  const subscribers: PathSubscriber[] = [];
  for (const s of allSubscribers) {
    if (!tracksPaths(s)) {
      continue;
    }
    const watchedPaths = normalizedPaths(s.watchedPaths);
    if (watchedPaths.length > 0) {
      subscribers.push({ ...s, watchedPaths });
    }
  }
  return subscribers;
};

const loadExistingStoredCommits = async (
  prisma: PrismaClient,
  repositoryId: string,
  polled: ReadonlyMap<string, PolledCommit>,
): Promise<{ storedBySha: Map<string, StoredCommit>; takenShortShas: Set<string> }> => {
  const shas = [...polled.keys()];
  const existing: StoredCommit[] =
    shas.length > 0
      ? await prisma.release.findMany({
          where: {
            repositoryId,
            source: "COMMIT",
            tagName: { in: [...new Set(shas.map((sha) => sha.slice(0, 7)))] },
          },
          select: STORED_COMMIT_SELECT,
        })
      : [];
  const storedBySha = new Map<string, StoredCommit>();
  for (const row of existing) {
    if (row.tagSha !== null && row.tagSha !== "" && polled.has(row.tagSha)) {
      storedBySha.set(row.tagSha, row);
    }
  }
  return { storedBySha, takenShortShas: new Set(existing.map((row) => row.tagName)) };
};

/**
 * The path step of a poll ("Files / folders"). Collects the watched paths of every
 * subscriber with "Files / folders" on (deduplicated), reads the newest commits touching each one, stores the
 * unknown commits once each (with their changed files), then plans the per-subscriber fan-out
 * ({@link planPathFanOut}). Returns the polled paths for the caller to persist on the repository.
 *
 * Best effort: any failure (rate limit included) is logged and the step is skipped, so the next
 * poll retries. It never fails release polling or pauses the queue. Returns `null` when skipped.
 */
export const pollRepoPaths = async (
  deps: PathStepDeps,
  repo: PathPollTarget,
  candidates: TokenCandidate[],
  jobSignal?: AbortSignal,
  preloadedSubscribers?: () => Promise<SubscriberWithMode[]>,
): Promise<PathStepResult | null> => {
  const { prisma, redis } = deps;
  const now = () => deps.now?.() ?? new Date();
  const fetchCommits = deps.fetchCommits ?? fetchCommitsForPath;
  const fetchDetail = deps.fetchDetail ?? fetchCommitDetail;
  try {
    const [repository, allSubscribers] = await Promise.all([
      repo.polledPaths
        ? Promise.resolve({ polledPaths: repo.polledPaths })
        : prisma.repository.findUnique({ where: { id: repo.id }, select: { polledPaths: true } }),
      preloadedSubscribers ? preloadedSubscribers() : loadSubscribers(prisma, repo.id),
    ]);
    const subscribers = filterPathSubscribers(allSubscribers);
    if (!repository || subscribers.length === 0) {
      return null;
    }

    const paths = [...new Set(subscribers.flatMap((s) => s.watchedPaths))];
    const [firstPath, ...restPaths] = paths;
    if (firstPath === undefined) {
      return null;
    }
    const polledBefore = new Set(repository.polledPaths);
    const newlyAdded = new Set(paths).difference(polledBefore);

    // 1. Read cached ETags for already-polled paths, then fetch newest commits per path concurrently.
    const etagByPath = await loadCachedPathEtags(redis, repo.id, paths, newlyAdded);

    const polled = new Map<string, PolledCommit>();
    const updatedEtags: { path: string; etag: string }[] = [];
    const fetchOnePath = async (path: string, accessToken: string | undefined) => {
      const etag = etagByPath.get(path) ?? undefined;
      return await fetchCommits({
        owner: repo.owner,
        name: repo.name,
        path,
        ...(etag !== undefined && etag !== "" ? { etag } : {}),
        onEtag: (nextEtag) => {
          if (nextEtag !== null && nextEtag !== "" && nextEtag !== etag) {
            updatedEtags.push({ path, etag: nextEtag });
          }
        },
        ...(accessToken === undefined ? {} : { accessToken }),
        signal: requestSignal(jobSignal),
      });
    };

    // Resolve the first working token on paths[0], then fetch remaining paths with bounded concurrency.
    const firstResult = await withTokenFallback(
      candidates,
      0,
      async (accessToken) => await fetchOnePath(firstPath, accessToken),
    );
    const tokenIndex = firstResult.index;
    const token = candidates[tokenIndex]?.token;
    const restResults = await mapWithConcurrency(
      restPaths,
      async (path) => await fetchOnePath(path, token),
      PATH_POLL_CONCURRENCY,
    );
    const pathResults = [firstResult.value, ...restResults];
    for (const [idx, path] of paths.entries()) {
      for (const summary of pathResults[idx] ?? []) {
        const entry = polled.get(summary.sha) ?? { summary, matchedBy: new Set<string>() };
        entry.matchedBy.add(path);
        polled.set(summary.sha, entry);
      }
    }

    // 2. Which are stored already. Indexed by (repositoryId, source, tagName) where tagName is the 7-char short SHA.
    const { storedBySha, takenShortShas } = await loadExistingStoredCommits(
      prisma,
      repo.id,
      polled,
    );

    // 3. File details of the unknown commits, before the transaction (no connection held during
    // network I/O). A failed detail stores the commit without files; a rate limit skips the step.
    const unknownCommits = [...polled.entries()].filter(
      ([sha]) => !storedBySha.has(sha) && !takenShortShas.has(sha.slice(0, 7)),
    );
    const rows = await fetchUnknownCommitDetails({
      unknownCommits,
      repo,
      token,
      fetchDetail,
      jobSignal,
    });

    const result = await prisma.$transaction(async (tx) => {
      const createData = [];
      for (const row of rows) {
        createData.push({ ...row, repositoryId: repo.id });
      }
      const created: StoredCommit[] =
        createData.length > 0
          ? await tx.release.createManyAndReturn({
              data: createData,
              // (repositoryId, source, tagName) is unique; a concurrent poll may insert the same commits.
              skipDuplicates: true,
              select: STORED_COMMIT_SELECT,
            })
          : [];
      for (const row of created) {
        if (row.tagSha !== null && row.tagSha !== "") {
          storedBySha.set(row.tagSha, row);
        }
      }
      if (created.length < createData.length) {
        const createdTagNames = new Set(created.map((row) => row.tagName));
        const skippedShortShas = createData
          .map((row) => row.tagName)
          .filter((tagName) => !createdTagNames.has(tagName));
        if (skippedShortShas.length > 0) {
          const raced = await tx.release.findMany({
            where: {
              repositoryId: repo.id,
              source: "COMMIT",
              tagName: { in: skippedShortShas },
            },
            select: STORED_COMMIT_SELECT,
          });
          for (const row of raced) {
            if (row.tagSha !== null && row.tagSha !== "" && polled.has(row.tagSha)) {
              storedBySha.set(row.tagSha, row);
            }
          }
        }
      }

      // A stored commit found through a path it does not list yet (a newly watched path, or its
      // file list was missing or truncated): record the path, so seeding on add matches it.
      const pathUpdates: { id: string; paths: string[]; fallbackChangedPaths: string[] }[] = [];
      for (const [sha, row] of storedBySha) {
        const matchedBy = polled.get(sha)?.matchedBy;
        if (!matchedBy) {
          continue;
        }
        const missing = [...matchedBy].filter((path) => !row.changedPaths.includes(path));
        if (missing.length === 0) {
          continue;
        }
        row.changedPaths = [...row.changedPaths, ...missing];
        pathUpdates.push({
          id: row.id,
          paths: missing,
          fallbackChangedPaths: row.changedPaths,
        });
      }
      if (pathUpdates.length > 0 && typeof tx.$executeRaw === "function") {
        const payload = pathUpdates.map(({ id, paths: addedPaths }) => ({
          id,
          paths: addedPaths,
        }));
        await tx.$executeRaw`
          UPDATE "Release" AS r
          SET "changedPaths" = ARRAY(SELECT DISTINCT p FROM unnest(r."changedPaths" || v.paths) AS p ORDER BY p)
          FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS v("id" text, "paths" text[])
          WHERE r."id" = v."id"
        `;
      } else if (pathUpdates.length > 0) {
        await Promise.all(
          pathUpdates.map(
            async (update) =>
              await tx.release.update({
                where: { id: update.id },
                data: { changedPaths: update.fallbackChangedPaths },
                select: { id: true },
              }),
          ),
        );
      }

      const commits = [...polled].flatMap(([sha, { matchedBy }]) => {
        const stored = storedBySha.get(sha);
        return stored ? [{ stored, matchedBy }] : [];
      });
      const { plan, readStates, freshIds, importedIds } = planPathFanOut({
        subscribers,
        commits,
        createdIds: new Set(created.map((row) => row.id)),
        newlyAdded,
      });

      // Imported commits a user already has a state for (seeded on add, or read) keep it and are
      // not news. Fresh commits were inserted just now, so nobody has a state for them yet.
      const importedStates = plan.states.filter((state) => !freshIds.has(state.releaseId));
      const alreadyKnown =
        importedStates.length > 0
          ? await tx.userReleaseState.findMany({
              where: {
                userId: { in: [...new Set(importedStates.map((s) => s.userId))] },
                releaseId: { in: [...new Set(importedStates.map((s) => s.releaseId))] },
              },
              select: { userId: true, releaseId: true },
            })
          : [];
      const known = new Set(alreadyKnown.map((s) => `${s.userId}:${s.releaseId}`));
      const isNew = (state: { userId: string; releaseId: string }) =>
        !known.has(`${state.userId}:${state.releaseId}`);
      const finalPlan: FanOutPlan = {
        states: plan.states.filter(isNew),
        deliveries: plan.deliveries
          .map(({ userId, releases }) => ({
            userId,
            releases: releases.filter((release) => isNew({ userId, releaseId: release.id })),
          }))
          .filter((delivery) => delivery.releases.length > 0),
        notifications: plan.notifications,
      };

      const states: { userId: string; releaseId: string; isRead: boolean }[] = [];
      for (const state of finalPlan.states) {
        states.push({ ...state, isRead: false });
      }
      for (const state of readStates) {
        states.push({ ...state, isRead: true });
      }
      if (states.length > 0) {
        await createUserReleaseStatesInBatches(tx, states);
      }
      if (finalPlan.notifications.length > 0) {
        await storeReleaseNotificationIntents(tx, repo.id, finalPlan.notifications);
      }

      return {
        counts: {
          paths: paths.length,
          received: polled.size,
          stored: created.length,
          fresh: freshIds.size,
          imported: importedIds.size,
        },
        polledAt: now(),
        polledPaths: paths,
        plan: finalPlan,
      };
    });

    await savePathEtags(redis, repo.id, updatedEtags);

    log.info(
      `${repo.fullName}: ${result.counts.paths} watched path(s) (${newlyAdded.size} new), ${result.counts.received} commits received, ` +
        `${result.counts.stored} stored, ${result.counts.fresh} new, ${result.counts.imported} imported, ` +
        `fanned out to ${result.plan.deliveries.length} user(s)`,
    );
    return result;
  } catch (error) {
    log.error(`${repo.fullName}: path step skipped`, error);
    return null;
  }
};
