import type { Prisma } from "@repopulse/db";
import { INITIAL_RELEASES_LIMIT } from "@repopulse/github";

import { commitMatchesAnyPath } from "@/lib/watched-paths";

/**
 * Read state of "Files / folders" subscriptions. Commit rows are shared by everyone
 * watching paths of a repository; a user sees a commit only through their `UserReleaseState` row
 * (see `visibleReleasesWhere`). So whenever a user's watched paths change, their state rows must
 * follow: rows of commits that no longer match go, matching stored commits get one.
 *
 * Not a `"use server"` module: it is called from Server Actions, never from the browser.
 */

export interface CommitStatePlan {
  /** Matching commits without a state that become unread (the newest {@link INITIAL_RELEASES_LIMIT} matches). */
  unread: string[];
  /** Older matching commits without a state: visible, but read. */
  read: string[];
  /** States of commits that no longer match. */
  prune: string[];
  /** Matching stored commits in total. */
  matching: number;
}

/**
 * Pure planner. `commits` must be sorted newest first. Existing states of matching commits are
 * kept as they are (read or unread).
 */
export const planCommitStates = (
  commits: readonly { id: string; changedPaths: string[] }[],
  watchedPaths: readonly string[],
  existingStateIds: ReadonlySet<string>,
  limit = INITIAL_RELEASES_LIMIT,
): CommitStatePlan => {
  const plan: CommitStatePlan = { unread: [], read: [], prune: [], matching: 0 };
  for (const commit of commits) {
    if (!commitMatchesAnyPath(commit.changedPaths, watchedPaths)) {
      if (existingStateIds.has(commit.id)) {
        plan.prune.push(commit.id);
      }
      continue;
    }
    const rank = plan.matching;
    plan.matching += 1;
    if (existingStateIds.has(commit.id)) {
      continue;
    }
    (rank < limit ? plan.unread : plan.read).push(commit.id);
  }
  return plan;
};

const COMMIT_STATES_SCAN_LIMIT = 5000;
const COMMIT_STATES_CREATE_BATCH = 2000;

/** Applies {@link planCommitStates} for one user and repository inside a transaction. */
export const syncCommitStates = async (
  tx: Prisma.TransactionClient,
  userId: string,
  repositoryId: string,
  watchedPaths: readonly string[],
): Promise<CommitStatePlan> => {
  const [commits, states] = await Promise.all([
    tx.release.findMany({
      where: { repositoryId, source: "COMMIT" },
      orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
      take: COMMIT_STATES_SCAN_LIMIT,
      select: { id: true, changedPaths: true },
    }),
    tx.userReleaseState.findMany({
      where: { userId, release: { repositoryId, source: "COMMIT" } },
      select: { releaseId: true },
    }),
  ]);
  const plan = planCommitStates(commits, watchedPaths, new Set(states.map((s) => s.releaseId)));

  if (plan.prune.length > 0) {
    await tx.userReleaseState.deleteMany({ where: { userId, releaseId: { in: plan.prune } } });
  }
  const seed = [
    ...plan.unread.map((releaseId) => ({ userId, releaseId, isRead: false })),
    ...plan.read.map((releaseId) => ({ userId, releaseId, isRead: true })),
  ];
  const batches: (typeof seed)[] = [];
  for (let i = 0; i < seed.length; i += COMMIT_STATES_CREATE_BATCH) {
    batches.push(seed.slice(i, i + COMMIT_STATES_CREATE_BATCH));
  }
  await Promise.all(
    batches.map(
      async (data) =>
        await tx.userReleaseState.createMany({
          data,
          skipDuplicates: true,
        }),
    ),
  );
  return plan;
};

/** Whether a poll must run to import commits of `watchedPaths` that were never polled. */
export const needsPathImport = (
  watchedPaths: readonly string[],
  repository: { polledPaths: string[]; lastPathsPolledAt: Date | null },
): boolean => {
  if (repository.lastPathsPolledAt === null) {
    return true;
  }
  const polled = new Set(repository.polledPaths);
  return watchedPaths.some((path) => !polled.has(path));
};
