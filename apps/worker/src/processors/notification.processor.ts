import { UnrecoverableError } from "bullmq";
import type { Job } from "bullmq";

import {
  claimNotificationDelivery,
  loadSmtpSettings,
  markNotificationDeliverySent,
  releaseNotificationDelivery,
  SmtpPasswordUnreadableError,
} from "@repopulse/db";
import type { DecryptedSmtpSettings, PrismaClient } from "@repopulse/db";
import {
  dispatchNotification,
  isDeliverableChannel,
  NotificationDeliveryError,
  toSmtpConfig,
} from "@repopulse/notifications";
import { notificationJobId, QUEUE_NAMES } from "@repopulse/queue";
import type { NotificationJobData } from "@repopulse/queue";

import { createLogger } from "../logger.js";
import { isSnoozed, passesNotificationLevel } from "./fan-out.js";

const log = createLogger("notification-dispatch");

type NotificationSkipReason =
  | "RULE_GONE"
  | "RULE_DISABLED"
  /** The rule no longer covers releases (`events`). */
  | "EVENT_DISABLED"
  | "RELEASE_GONE"
  | "NOT_MAJOR"
  | "UNSUBSCRIBED"
  | "TAG_REMOVED"
  /** The subscription was snoozed after the fan-out queued the job. */
  | "SNOOZED"
  /** The subscription's notification level was lowered after the fan-out queued the job. */
  | "NOTIFICATION_LEVEL"
  | "UNSUPPORTED_CHANNEL"
  | "ALREADY_SENT";

export type NotificationOutcome =
  | { status: "SKIPPED"; reason: NotificationSkipReason }
  | { status: "SENT"; channel: string; destination: string };

export interface NotificationDeps {
  prisma: PrismaClient;
  /** Injected in tests. */
  dispatch?: typeof dispatchNotification;
  loadSmtp?: () => Promise<DecryptedSmtpSettings | null>;
  signal?: AbortSignal;
}

/**
 * `notification-dispatch` job: `{ ruleId, releaseId, userId }`, queued by the repo-poll fan-out.
 *
 * The rule is re-checked here because it may have changed since the fan-out: disabled, deleted,
 * switched to major-only, or the user untracked the repository, removed the tag, snoozed the repository or lowered
 * its notification level.
 *
 * Retries (`NOTIFICATION_JOB_OPTIONS`: 3 attempts, exponential from 5 s) are for transient
 * failures only. A permanent one (4xx, blocked URL, SMTP missing) throws `UnrecoverableError`,
 * which fails the job at once.
 *
 * Email rules read the SMTP settings (Admin → Email) via `deps.loadSmtp` (cached for 15 s in the
 * worker process), so changes saved in the UI apply without restarting the worker.
 */
type LoadedRelease = NonNullable<Awaited<ReturnType<PrismaClient["release"]["findUnique"]>>>;

const checkNotificationTarget = (
  rule: {
    userId: string;
    enabled: boolean;
    events: readonly string[];
    onlyMajorReleases: boolean;
    channel: string;
  } | null,
  release: { semverType: LoadedRelease["semverType"] } | null,
  user: { id: string } | null,
  userId: string,
): NotificationSkipReason | null => {
  if (!rule || rule.userId !== userId || !user) {
    return "RULE_GONE";
  }
  if (!rule.enabled) {
    return "RULE_DISABLED";
  }
  if (!rule.events.includes("RELEASES")) {
    return "EVENT_DISABLED";
  }
  if (!release) {
    return "RELEASE_GONE";
  }
  if (rule.onlyMajorReleases && release.semverType !== "MAJOR") {
    return "NOT_MAJOR";
  }
  if (!isDeliverableChannel(rule.channel)) {
    return "UNSUPPORTED_CHANNEL";
  }
  return null;
};

const checkSubscription = async (
  prisma: PrismaClient,
  userId: string,
  repositoryId: string,
  tagId: string | null,
  release: Parameters<typeof passesNotificationLevel>[1],
): Promise<NotificationSkipReason | null> => {
  const subscription = await prisma.userSubscription.findUnique({
    where: { userId_repositoryId: { userId, repositoryId } },
    select: { tags: { select: { tagId: true } }, notificationLevel: true, snoozedUntil: true },
  });
  if (!subscription) {
    return "UNSUBSCRIBED";
  }
  if (tagId !== null && tagId !== "" && !subscription.tags.some((t) => t.tagId === tagId)) {
    return "TAG_REMOVED";
  }
  if (isSnoozed(subscription.snoozedUntil, new Date())) {
    return "SNOOZED";
  }
  if (!passesNotificationLevel(subscription.notificationLevel, release)) {
    return "NOTIFICATION_LEVEL";
  }
  return null;
};

export const processNotification = async (
  job: Job<NotificationJobData>,
  deps: NotificationDeps,
): Promise<NotificationOutcome> => {
  const { ruleId, releaseId, userId } = job.data;
  const ctx = { queue: QUEUE_NAMES.notification, jobId: job.id, ruleId, releaseId, userId };
  const skip = (reason: NotificationSkipReason): NotificationOutcome => {
    log.info({ ...ctx, reason }, `rule ${ruleId} / release ${releaseId}: skipped (${reason})`);
    return { status: "SKIPPED", reason };
  };

  const [rule, release, user] = await Promise.all([
    deps.prisma.notificationRule.findUnique({
      where: { id: ruleId },
      select: {
        id: true,
        userId: true,
        tagId: true,
        channel: true,
        destinationUrl: true,
        onlyMajorReleases: true,
        enabled: true,
        events: true,
        tag: { select: { name: true, colorHex: true } },
      },
    }),
    deps.prisma.release.findUnique({
      where: { id: releaseId },
      select: {
        id: true,
        repositoryId: true,
        tagName: true,
        title: true,
        bodyMarkdown: true,
        htmlUrl: true,
        semverType: true,
        isPrerelease: true,
        publishedAt: true,
        source: true,
        repository: { select: { fullName: true, htmlUrl: true, avatarUrl: true } },
      },
    }),
    deps.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true },
    }),
  ]);

  const targetSkip = checkNotificationTarget(rule, release, user, userId);
  if (targetSkip !== null || !rule || !release || !user || !isDeliverableChannel(rule.channel)) {
    return skip(targetSkip ?? "RULE_GONE");
  }

  const subscriptionSkip = await checkSubscription(
    deps.prisma,
    userId,
    release.repositoryId,
    rule.tagId,
    release,
  );
  if (subscriptionSkip !== null) {
    return skip(subscriptionSkip);
  }

  const deliveryId = job.id ?? notificationJobId(ruleId, releaseId);
  const claim = await claimNotificationDelivery(deps.prisma, deliveryId);
  if (claim === "ALREADY_SENT") {
    return skip("ALREADY_SENT");
  }
  if (claim === "IN_PROGRESS") {
    throw new Error(`Delivery ${deliveryId} is already in progress`);
  }

  const dispatch = deps.dispatch ?? dispatchNotification;
  const label = `${release.repository.fullName} ${release.tagName} via ${rule.channel} (rule ${ruleId})`;
  try {
    const smtp =
      rule.channel === "EMAIL_INSTANT"
        ? toSmtpConfig(await loadSmtp(deps.prisma, deps.loadSmtp))
        : null;
    const result = await dispatch(
      { rule, release, repository: release.repository, user },
      { smtp, idempotencyKey: deliveryId, ...(deps.signal ? { signal: deps.signal } : {}) },
    );
    try {
      await markNotificationDeliverySent(deps.prisma, deliveryId);
    } catch (markError) {
      log.error(
        { ...ctx, repositoryId: release.repositoryId, deliveryId, err: markError },
        `${label}: delivered, but could not mark NotificationDelivery ${deliveryId} as SENT`,
      );
    }
    const hasStatus = result.status !== undefined && result.status !== 0;
    log.info(
      {
        ...ctx,
        repositoryId: release.repositoryId,
        channel: result.channel,
        destination: result.destination,
        ...(hasStatus ? { status: result.status } : {}),
      },
      `${label}: delivered to ${result.destination}${hasStatus ? ` (HTTP ${result.status})` : ""}`,
    );
    return { status: "SENT", channel: result.channel, destination: result.destination };
  } catch (error) {
    await releaseNotificationDelivery(deps.prisma, deliveryId).catch(() => {});
    if (error instanceof NotificationDeliveryError && error.permanent) {
      log.warn(
        { ...ctx, repositoryId: release.repositoryId, err: error },
        `${label}: permanent failure, not retrying: ${error.message}`,
      );
      throw new UnrecoverableError(error.message);
    }
    const attempts = job.opts.attempts ?? 1;
    log.warn(
      {
        ...ctx,
        repositoryId: release.repositoryId,
        attempt: job.attemptsMade + 1,
        maxAttempts: attempts,
        err: error,
      },
      `${label}: attempt ${job.attemptsMade + 1}/${attempts} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw error;
  }
};

/** A stored password that can't be decrypted won't fix itself on retry. */
const loadSmtp = async (
  prisma: PrismaClient,
  loader?: () => Promise<DecryptedSmtpSettings | null>,
) => {
  try {
    return await (loader ? loader() : loadSmtpSettings(prisma));
  } catch (error) {
    if (error instanceof SmtpPasswordUnreadableError) {
      throw new NotificationDeliveryError(error.message, { permanent: true, cause: error });
    }
    throw error;
  }
};
