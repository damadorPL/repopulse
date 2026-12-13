import { createHash } from "node:crypto";

import type { Queue } from "bullmq";

import type { NotificationLevel, PrismaClient } from "@repopulse/db";
import { isDeliverableChannel } from "@repopulse/notifications";
import { publishUserEvent } from "@repopulse/queue";
import type { DepsNotifyJobData, RealtimeEvent, Redis } from "@repopulse/queue";

import { createLogger } from "../logger.js";
import { flushNotificationOutbox, storeNotificationIntents } from "../notification-outbox.js";

const log = createLogger("deps-notify");

type SemverLevel = "MAJOR" | "MINOR" | "PATCH" | "PRERELEASE" | "OTHER";

/**
 * Same semantics as `passesNotificationLevel` (`apps/worker/src/processors/fan-out.ts`), applied to an
 * update's `level`: `MINOR_AND_UP` skips patch / pre-release / other, `MAJOR_ONLY` keeps majors, `NONE` nothing.
 * Copied rather than imported: the deps module must not depend on the release worker.
 */
export const passesDependencyNotificationLevel = (
  level: NotificationLevel | undefined,
  updateLevel: SemverLevel | null,
): boolean => {
  switch (level ?? "ALL") {
    case "ALL": {
      return true;
    }
    case "NONE": {
      return false;
    }
    case "MAJOR_ONLY": {
      return updateLevel === "MAJOR";
    }
    case "MINOR_AND_UP": {
      return updateLevel === "MAJOR" || updateLevel === "MINOR";
    }
    default: {
      return false;
    }
  }
};

/** Publishing is best effort: the data is committed, a missed live update is fixed by the next page load. */
export const publish = async (
  redis: Pick<Redis, "publish">,
  userId: string,
  event: RealtimeEvent,
): Promise<void> => {
  try {
    await publishUserEvent(redis, userId, event);
  } catch (error) {
    log.error(`could not publish ${event.type} to user ${userId}`, error);
  }
};

export type NotifyQueue = Pick<Queue<DepsNotifyJobData>, "addBulk">;

/** Enabled, untagged, deliverable rules of `userId` that cover `event`. */
export const rulesFor = async (
  prisma: Pick<PrismaClient, "notificationRule">,
  userId: string,
  event: "DEPENDENCY_UPDATES" | "DEPENDENCY_PULL_REQUESTS",
): Promise<{ id: string }[]> => {
  const rules = await prisma.notificationRule.findMany({
    where: { userId, enabled: true, tagId: null, events: { has: event } },
    select: { id: true, channel: true },
  });
  return rules
    .filter((rule) => isDeliverableChannel(rule.channel))
    .map((rule) => ({ id: rule.id }));
};

export type PullRequestNotificationProject = {
  id: string;
  userId: string;
  fullName: string;
  notificationLevel: NotificationLevel;
};
export type PullRequestNotificationEvent = "opened" | "updated" | "edited" | "access_lost";
type OutboxTx = Pick<PrismaClient, "notificationRule" | "dependencyNotificationOutbox">;

/** Builds `pull_request` notification payloads for all matching rules on `prismaOrTx`. */
const buildPullRequestIntents = async (
  prismaOrTx: Pick<PrismaClient, "notificationRule">,
  project: PullRequestNotificationProject,
  prId: string,
  event: PullRequestNotificationEvent,
  dedupKey: string,
): Promise<DepsNotifyJobData[]> => {
  if (project.notificationLevel === "NONE") {
    return [];
  }
  const rules = await rulesFor(prismaOrTx, project.userId, "DEPENDENCY_PULL_REQUESTS");
  return rules.map((rule) => ({
    ruleId: rule.id,
    projectId: project.id,
    kind: "pull_request" as const,
    prId,
    event,
    dedupKey,
  }));
};

/** Stores `pull_request` outbox intents inside the state-committing transaction. */
export const enqueuePullRequestNotificationIntents = async (
  tx: OutboxTx,
  project: PullRequestNotificationProject,
  prId: string,
  event: PullRequestNotificationEvent,
  dedupKey: string,
): Promise<number> => {
  const intents = await buildPullRequestIntents(tx, project, prId, event, dedupKey);
  if (intents.length > 0) {
    await storeNotificationIntents(tx, intents);
  }
  return intents.length;
};

/** Best-effort flush after committing notification intents; periodic recovery retries failures. */
export const flushOutboxBestEffort = async (
  prisma: Pick<PrismaClient, "dependencyNotificationOutbox">,
  notifyQueue: NotifyQueue,
  context: { queue: string; projectId: string; fullName: string },
): Promise<void> => {
  try {
    await flushNotificationOutbox(prisma, notifyQueue);
  } catch (error) {
    log.error(
      { queue: context.queue, projectId: context.projectId, err: error },
      `${context.fullName}: notification intents saved; enqueue will be retried`,
    );
  }
};

/**
 * Deterministic digest id: the same set of (update, target) pairs always maps to the same jobIds, so a retried scan
 * cannot double-send. The target is part of the key because a row keeps its id when a newer target appears: keyed
 * by ids alone, the digest of the new target would collide with the old one (kept 7 days for dedup) and be dropped.
 */
export const digestScanId = (
  projectId: string,
  updates: readonly { id: string; targetVersion: string | null }[],
): string => {
  const keys = updates.map((update) => `${update.id}@${update.targetVersion ?? ""}`).toSorted();
  return createHash("sha1")
    .update(projectId)
    .update("\0")
    .update(keys.join(","))
    .digest("hex")
    .slice(0, 20);
};
