import type { NotificationLevel, Prisma, PrismaClient, TrackMode } from "@repopulse/db";
import {
  buildTagChangelog,
  compareCommits,
  fetchRecentTags,
  isGitHubHttpError,
  mapTag,
} from "@repopulse/github";
import type { CompareResult, GitTag, MappedTag } from "@repopulse/github";

import { createLogger } from "../logger.js";
import { storeReleaseNotificationIntents } from "../release-notification-outbox.js";
import { createUserReleaseStatesInBatches } from "./batch-db.js";
import { mapWithConcurrency } from "./concurrency.js";
import { EMPTY_FAN_OUT_PLAN, planFanOut, selectFreshReleases } from "./fan-out.js";
import type { FanOutPlan, FanOutSubscriber } from "./fan-out.js";
import type { TokenCandidate } from "./github-tokens.js";

const log = createLogger("repo-tags");

const GITHUB_REQUEST_TIMEOUT_MS = 30_000;
const TAG_COMPARE_CONCURRENCY = 4;

/** Columns the fan-out needs from a stored release or tag row. */
export const STORED_RELEASE_SELECT = {
  id: true,
  tagName: true,
  isPrerelease: true,
  semverType: true,
  publishedAt: true,
} satisfies Prisma.ReleaseSelect;

export type SubscriberWithMode = FanOutSubscriber & {
  trackMode: TrackMode;
  /** "Files / folders" is on, independently of `trackMode`. */
  trackPaths: boolean;
  /** Watched paths; only meaningful while `trackPaths` is on. */
  watchedPaths: string[];
};

type Tx = Prisma.TransactionClient | PrismaClient;

/** Every subscriber of a repository with what the fan-out needs, plus their tracking mode. */
export const loadSubscribers = async (
  tx: Tx,
  repositoryId: string,
): Promise<SubscriberWithMode[]> => {
  const subscriptions = await tx.userSubscription.findMany({
    where: { repositoryId },
    select: {
      userId: true,
      includePrereleases: true,
      trackMode: true,
      trackPaths: true,
      watchedPaths: true,
      notificationLevel: true,
      snoozedUntil: true,
      tags: { select: { tagId: true } },
      user: {
        select: {
          notificationRules: {
            where: { enabled: true },
            select: { id: true, tagId: true, channel: true, onlyMajorReleases: true, events: true },
          },
        },
      },
    },
  });
  return subscriptions.map((s) => {
    // Defensive fallbacks for partial/legacy test mocks (Prisma schema defaults these to non-null).
    const row = s as Omit<typeof s, "watchedPaths" | "notificationLevel"> & {
      watchedPaths?: string[] | null;
      notificationLevel?: NotificationLevel | null;
    };
    return {
      userId: row.userId,
      includePrereleases: row.includePrereleases,
      trackMode: row.trackMode,
      trackPaths: row.trackPaths,
      watchedPaths: row.watchedPaths ?? [],
      notificationLevel: row.notificationLevel ?? "ALL",
      snoozedUntil: row.snoozedUntil ?? null,
      tagIds: row.tags.map((t) => t.tagId),
      rules: row.user.notificationRules,
    };
  });
};

export const tracksTags = (subscriber: SubscriberWithMode): boolean =>
  subscriber.trackMode === "TAGS_AND_COMMITS";

/** GitHub Releases are shown in "Releases only" and "Releases + tags", not to a paths-only (`NONE`) subscription. */
export const tracksReleases = (subscriber: SubscriberWithMode): boolean =>
  subscriber.trackMode !== "NONE";

export interface TagPollTarget {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  htmlUrl: string;
}

export interface TagStepResult {
  received: number;
  stored: number;
  fresh: number;
  polledAt: Date;
  plan: FanOutPlan;
}

export interface TagStepDeps {
  prisma: PrismaClient;
  fetchTags?: typeof fetchRecentTags | undefined;
  compare?: typeof compareCommits | undefined;
  now?: (() => Date) | undefined;
}

const requestSignal = (jobSignal: AbortSignal | undefined): AbortSignal => {
  const timeout = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
  return jobSignal ? AbortSignal.any([jobSignal, timeout]) : timeout;
};

/** GraphQL needs a token: tries each subscriber token, moving on only on 401. */
const fetchTagsWithFallback = async (
  deps: TagStepDeps,
  repo: TagPollTarget,
  candidates: TokenCandidate[],
  jobSignal: AbortSignal | undefined,
): Promise<{ tags: GitTag[]; token: string } | null> => {
  const tokens = candidates.filter((c): c is TokenCandidate & { token: string } =>
    Boolean(c.token),
  );
  const fetchTags = deps.fetchTags ?? fetchRecentTags;
  for (const [index, candidate] of tokens.entries()) {
    try {
      const tags = await fetchTags({
        owner: repo.owner,
        name: repo.name,
        accessToken: candidate.token,
        signal: requestSignal(jobSignal),
      });
      return { tags, token: candidate.token };
    } catch (error) {
      if (isGitHubHttpError(error) && error.status === 401 && index < tokens.length - 1) {
        continue;
      }
      throw error;
    }
  }
  return null;
};

/**
 * The tag step of a poll ("Releases + tags"). Reads the newest tags, stores those with
 * no row yet (neither a tag nor a GitHub Release of the same name) with "commits since the previous
 * tag" as changelog, and fans out the fresh ones (newer than every `RELEASE` or `TAG` row stored before this poll)
 * to `TAGS_AND_COMMITS` subscribers only.
 *
 * Best effort: any failure is logged and the step is skipped (the next poll retries), so tags can
 * never break release polling or pause the queue. Returns `null` when skipped.
 */
export const pollRepoTags = async (
  deps: TagStepDeps,
  repo: TagPollTarget,
  candidates: TokenCandidate[],
  newestKnownAt: Date | null,
  jobSignal?: AbortSignal,
  preloadedSubscribers?: () => Promise<SubscriberWithMode[]>,
): Promise<TagStepResult | null> => {
  const { prisma } = deps;
  const now = () => deps.now?.() ?? new Date();
  try {
    const fetched = await fetchTagsWithFallback(deps, repo, candidates, jobSignal);
    if (!fetched) {
      log.warn(
        `${repo.fullName}: no subscriber token available; tags need an authenticated GraphQL request, skipping`,
      );
      return null;
    }
    const { tags, token } = fetched;

    const existing =
      tags.length > 0
        ? await prisma.release.findMany({
            // Commit rows are keyed by short SHA and never shadow a tag.
            where: {
              repositoryId: repo.id,
              source: { in: ["RELEASE", "TAG"] },
              tagName: { in: tags.map((t) => t.name) },
            },
            select: { tagName: true },
          })
        : [];
    const known = new Set(existing.map((r) => r.tagName));

    // Bodies before the transaction: no DB connection held during network I/O. `tags` is newest
    // first, so the previous tag of tags[i] is tags[i + 1].
    const compare = deps.compare ?? compareCommits;
    const missingPairs: { tag: GitTag; previous: GitTag | undefined }[] = [];
    for (const [index, tag] of tags.entries()) {
      if (!known.has(tag.name)) {
        missingPairs.push({ tag, previous: tags[index + 1] });
      }
    }
    const rows: MappedTag[] = await mapWithConcurrency(
      missingPairs,
      async ({ tag, previous }) => {
        let comparison: CompareResult | null = null;
        if (previous) {
          try {
            comparison = await compare({
              owner: repo.owner,
              name: repo.name,
              base: previous.name,
              head: tag.name,
              accessToken: token,
              signal: requestSignal(jobSignal),
            });
          } catch (error) {
            log.warn(
              `${repo.fullName}: could not compare ${previous.name}...${tag.name}; storing ${tag.name} without commits (${String(error)})`,
            );
          }
        }
        return mapTag(tag, repo.htmlUrl, buildTagChangelog(tag, comparison));
      },
      TAG_COMPARE_CONCURRENCY,
    );

    let result: TagStepResult;
    if (rows.length === 0) {
      result = {
        received: tags.length,
        stored: 0,
        fresh: 0,
        polledAt: now(),
        plan: EMPTY_FAN_OUT_PLAN,
      };
    } else {
      // Pre-resolve shared outer subscribers before opening `$transaction` so we never hold one pool
      // connection while awaiting another.
      const mayHaveFresh = rows.some(
        (row) => newestKnownAt === null || row.publishedAt > newestKnownAt,
      );
      const resolvedSubscribers =
        mayHaveFresh && preloadedSubscribers ? await preloadedSubscribers() : undefined;

      result = await prisma.$transaction(async (tx) => {
        const createData = [];
        for (const row of rows) {
          createData.push({ ...row, repositoryId: repo.id });
        }
        const created = await tx.release.createManyAndReturn({
          data: createData,
          // (repositoryId, source, tagName) is unique; a concurrent poll may insert the same tags.
          skipDuplicates: true,
          select: STORED_RELEASE_SELECT,
        });

        const fresh = selectFreshReleases(created, newestKnownAt);
        let plan = EMPTY_FAN_OUT_PLAN;
        if (fresh.length > 0) {
          const allSubscribers = resolvedSubscribers ?? (await loadSubscribers(tx, repo.id));
          const subscribers = allSubscribers.filter(tracksTags);
          plan = planFanOut(subscribers, fresh);
          if (plan.states.length > 0) {
            await createUserReleaseStatesInBatches(
              tx,
              plan.states.map((state) => ({ ...state, isRead: false })),
            );
          }
          if (plan.notifications.length > 0) {
            await storeReleaseNotificationIntents(tx, repo.id, plan.notifications);
          }
        }
        return {
          received: tags.length,
          stored: created.length,
          fresh: fresh.length,
          polledAt: now(),
          plan,
        };
      });
    }

    log.info(
      `${repo.fullName}: ${result.received} tags received, ${result.stored} stored, ${result.fresh} new, ` +
        `fanned out to ${result.plan.deliveries.length} user(s)`,
    );
    return result;
  } catch (error) {
    log.error(`${repo.fullName}: tag step skipped`, error);
    return null;
  }
};
