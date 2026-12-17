import { UnrecoverableError } from "bullmq";
import type { Job } from "bullmq";

import {
  claimNotificationDelivery,
  loadDepsEnabled,
  loadSmtpSettings,
  markNotificationDeliverySent,
  releaseNotificationDelivery,
  SmtpPasswordUnreadableError,
} from "@repopulse/db";
import type { DecryptedSmtpSettings, PrismaClient } from "@repopulse/db";
import { parseTarget } from "@repopulse/deps";
import {
  dispatchDependencyNotification,
  isDeliverableChannel,
  NotificationDeliveryError,
  resolveAppBaseUrl,
  toSmtpConfig,
} from "@repopulse/notifications";
import type { DependencyUpdateInput } from "@repopulse/notifications";
import { DEPS_QUEUE_NAMES, depsNotifyJobId } from "@repopulse/queue";
import type { DepsNotifyJobData } from "@repopulse/queue";

import { createLogger } from "../logger.js";
import { passesDependencyNotificationLevel } from "./notify-jobs.js";

const log = createLogger("deps-notify");

type DepsNotifySkipReason =
  | "DISABLED"
  | "RULE_GONE"
  | "RULE_DISABLED"
  | "EVENT_DISABLED"
  | "TAG_SCOPED"
  | "UNSUPPORTED_CHANNEL"
  | "PROJECT_GONE"
  | "NOTIFICATION_LEVEL"
  | "MODE_CHANGED"
  | "PULL_REQUEST_GONE"
  | "NOTHING_LEFT"
  | "ALREADY_SENT";

export type DepsNotifyOutcome =
  | { status: "SKIPPED"; reason: DepsNotifySkipReason }
  | { status: "SENT"; channel: string; destination: string };

export interface DepsNotifyDeps {
  prisma: PrismaClient;
  /** Injected in tests. */
  dispatch?: typeof dispatchDependencyNotification;
  loadDepsEnabled?: () => Promise<boolean>;
  loadSmtp?: () => Promise<DecryptedSmtpSettings | null>;
  appBaseUrl?: string;
  signal?: AbortSignal;
}

type NotifyRule = NonNullable<Awaited<ReturnType<PrismaClient["notificationRule"]["findUnique"]>>>;
type NotifyProject = NonNullable<
  Awaited<ReturnType<PrismaClient["dependencyProject"]["findUnique"]>>
>;

const validateNotifyTarget = async (
  prisma: PrismaClient,
  data: DepsNotifyJobData,
  skip: (reason: DepsNotifySkipReason) => DepsNotifyOutcome,
): Promise<
  | { ok: false; outcome: DepsNotifyOutcome }
  | {
      ok: true;
      rule: Pick<
        NotifyRule,
        "id" | "userId" | "tagId" | "channel" | "destinationUrl" | "enabled" | "events"
      >;
      project: Pick<
        NotifyProject,
        "id" | "userId" | "fullName" | "owner" | "name" | "notificationLevel" | "updateMode"
      >;
    }
> => {
  const [rule, project] = await Promise.all([
    prisma.notificationRule.findUnique({
      where: { id: data.ruleId },
      select: {
        id: true,
        userId: true,
        tagId: true,
        channel: true,
        destinationUrl: true,
        enabled: true,
        events: true,
      },
    }),
    prisma.dependencyProject.findUnique({
      where: { id: data.projectId },
      select: {
        id: true,
        userId: true,
        fullName: true,
        owner: true,
        name: true,
        notificationLevel: true,
        updateMode: true,
      },
    }),
  ]);
  if (!project) {
    return { ok: false, outcome: skip("PROJECT_GONE") };
  }
  if (!rule || rule.userId !== project.userId) {
    return { ok: false, outcome: skip("RULE_GONE") };
  }
  if (!rule.enabled) {
    return { ok: false, outcome: skip("RULE_DISABLED") };
  }
  if (
    !rule.events.includes(
      data.kind === "digest" ? "DEPENDENCY_UPDATES" : "DEPENDENCY_PULL_REQUESTS",
    )
  ) {
    return { ok: false, outcome: skip("EVENT_DISABLED") };
  }
  if (rule.tagId !== null) {
    return { ok: false, outcome: skip("TAG_SCOPED") };
  }
  if (!isDeliverableChannel(rule.channel)) {
    return { ok: false, outcome: skip("UNSUPPORTED_CHANNEL") };
  }
  if (project.notificationLevel === "NONE") {
    return { ok: false, outcome: skip("NOTIFICATION_LEVEL") };
  }
  return { ok: true, rule, project };
};

const loadDigestUpdates = async (
  prisma: PrismaClient,
  project: Pick<NotifyProject, "id" | "notificationLevel">,
  updateIds: readonly string[],
): Promise<DependencyUpdateInput[]> => {
  const [manifests, rows] = await Promise.all([
    prisma.dependencyManifest.findMany({
      where: { projectId: project.id },
      select: { id: true, path: true, ecosystem: true },
    }),
    prisma.dependencyUpdate.findMany({
      where: { projectId: project.id, id: { in: [...updateIds] }, status: "OUTDATED" },
      select: {
        manifestId: true,
        ecosystem: true,
        name: true,
        currentVersion: true,
        targetVersion: true,
        level: true,
      },
    }),
  ]);
  const manifestById = new Map(manifests.map((m) => [m.id, m]));
  return rows.flatMap((row) => {
    if (
      row.targetVersion === null ||
      row.targetVersion.length === 0 ||
      !passesDependencyNotificationLevel(project.notificationLevel, row.level)
    ) {
      return [];
    }
    const manifest = manifestById.get(row.manifestId);
    if (!manifest) {
      return [];
    }
    return [
      {
        name: row.name,
        from: row.currentVersion,
        to: row.targetVersion,
        level: row.level,
        manifest: manifest.path,
        ecosystem: row.ecosystem ?? manifest.ecosystem,
      },
    ];
  });
};

interface PullRequestPayload {
  event: "opened" | "updated" | "edited" | "access_lost";
  number: number | null;
  url: string | null;
}

const loadPrPayload = async (
  prisma: PrismaClient,
  projectId: string,
  data: Extract<DepsNotifyJobData, { kind: "pull_request" }>,
): Promise<
  | { status: "ok"; updates: DependencyUpdateInput[]; pullRequest: PullRequestPayload }
  | { status: "gone" }
> => {
  const rawPr = await prisma.dependencyPullRequest.findUnique({
    where: { id: data.prId },
    select: { projectId: true, number: true, htmlUrl: true, targets: true },
  });
  const pr = rawPr?.projectId === projectId ? rawPr : null;
  if (!pr && data.event !== "access_lost") {
    return { status: "gone" };
  }
  const updates: DependencyUpdateInput[] = [];
  if (pr && pr.targets.length > 0) {
    const parsedTargets = pr.targets.flatMap((target) => {
      const parsed = parseTarget(target);
      return parsed ? [parsed] : [];
    });
    const targetNames = [...new Set(parsedTargets.map((t) => t.name))];
    const [manifests, rows] = await Promise.all([
      prisma.dependencyManifest.findMany({
        where: { projectId },
        select: { id: true, path: true, ecosystem: true },
      }),
      targetNames.length > 0
        ? prisma.dependencyUpdate.findMany({
            where: { projectId, name: { in: targetNames } },
            select: {
              manifestId: true,
              ecosystem: true,
              name: true,
              currentVersion: true,
              level: true,
            },
          })
        : [],
    ]);
    const manifestByPath = new Map(manifests.map((m) => [m.path, m]));
    const rowByManifestAndName = new Map(rows.map((r) => [`${r.manifestId}\0${r.name}`, r]));
    for (const parsed of parsedTargets) {
      const manifest = manifestByPath.get(parsed.manifestPath);
      const row = manifest ? rowByManifestAndName.get(`${manifest.id}\0${parsed.name}`) : undefined;
      updates.push({
        name: parsed.name,
        from: row?.currentVersion ?? null,
        to: parsed.version,
        level: row?.level ?? null,
        manifest: parsed.manifestPath,
        ...(row?.ecosystem
          ? { ecosystem: row.ecosystem }
          : manifest
            ? { ecosystem: manifest.ecosystem }
            : {}),
      });
    }
  }
  return {
    status: "ok",
    updates,
    pullRequest: { event: data.event, number: pr?.number ?? null, url: pr?.htmlUrl ?? null },
  };
};

const deliverNotification = async (params: {
  job: Job<DepsNotifyJobData>;
  deps: DepsNotifyDeps;
  rule: Pick<NotifyRule, "id" | "channel" | "destinationUrl">;
  project: Pick<NotifyProject, "id" | "userId" | "fullName" | "owner" | "name">;
  updates: DependencyUpdateInput[];
  pullRequest: PullRequestPayload | null;
  skip: (reason: DepsNotifySkipReason) => DepsNotifyOutcome;
  ctx: {
    queue: string;
    jobId: string | undefined;
    ruleId: string;
    projectId: string;
    kind: DepsNotifyJobData["kind"];
  };
}): Promise<DepsNotifyOutcome> => {
  const { job, deps, rule, project, updates, pullRequest, skip, ctx } = params;
  const { prisma } = deps;
  const { data } = job;
  const deliveryKey = job.id ?? depsNotifyJobId(data);
  const claim = await claimNotificationDelivery(prisma, deliveryKey);
  if (claim === "ALREADY_SENT") {
    return skip("ALREADY_SENT");
  }
  if (claim === "IN_PROGRESS") {
    throw new Error(`Notification delivery ${deliveryKey} is already in progress`);
  }

  const trimmedDestination = rule.destinationUrl?.trim();
  const needsUserEmail =
    rule.channel === "EMAIL_INSTANT" &&
    (trimmedDestination === undefined || trimmedDestination.length === 0);
  const appBaseUrl = (deps.appBaseUrl ?? resolveAppBaseUrl()).replace(/\/+$/u, "");
  const dispatch = deps.dispatch ?? dispatchDependencyNotification;
  const label = `${project.fullName} ${data.kind}${pullRequest ? ` (${pullRequest.event})` : ""} via ${rule.channel} (rule ${rule.id})`;
  let delivered = false;
  try {
    const user = needsUserEmail
      ? await prisma.user.findUnique({
          where: { id: project.userId },
          select: { email: true, name: true },
        })
      : null;
    const smtp =
      rule.channel === "EMAIL_INSTANT" ? toSmtpConfig(await loadSmtp(prisma, deps.loadSmtp)) : null;
    const result = await dispatch(
      {
        project: {
          fullName: project.fullName,
          url: `${appBaseUrl}/dependencies/${encodeURIComponent(project.owner)}/${encodeURIComponent(project.name)}`,
          htmlUrl: `https://github.com/${project.fullName}`,
        },
        kind: data.kind,
        updates,
        pullRequest,
        rule: { id: rule.id, channel: rule.channel, destinationUrl: rule.destinationUrl },
        user: user ? { email: user.email, name: user.name } : null,
      },
      {
        smtp,
        appBaseUrl,
        idempotencyKey: deliveryKey,
        ...(deps.signal ? { signal: deps.signal } : {}),
      },
    );
    delivered = true;
    await markNotificationDeliverySent(prisma, deliveryKey);
    const statusSuffix = result.status === undefined ? "" : ` (HTTP ${result.status})`;
    log.info(
      {
        ...ctx,
        channel: result.channel,
        destination: result.destination,
        ...(result.status === undefined ? {} : { status: result.status }),
      },
      `${label}: delivered to ${result.destination}${statusSuffix}`,
    );
    return { status: "SENT", channel: result.channel, destination: result.destination };
  } catch (error) {
    if (!delivered) {
      try {
        await releaseNotificationDelivery(prisma, deliveryKey);
      } catch (releaseError) {
        log.warn(
          { ...ctx, err: releaseError },
          `${label}: could not release notification delivery claim`,
        );
      }
    }
    if (error instanceof NotificationDeliveryError && error.permanent) {
      log.warn(
        { ...ctx, err: error },
        `${label}: permanent failure, not retrying: ${error.message}`,
      );
      throw new UnrecoverableError(error.message);
    }
    log.warn(
      { ...ctx, attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1, err: error },
      `${label}: attempt ${job.attemptsMade + 1}/${job.opts.attempts ?? 1} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw error;
  }
};

/**
 * `deps-notify` job: re-checks that the rule still exists, is enabled, covers the event and has
 * no tag, that the project still exists and its level / mode still allow it, then dispatches over the rule's
 * channel. Error classification like `notification-dispatch`: permanent → `UnrecoverableError`, else retried.
 */
export const processDepsNotify = async (
  job: Job<DepsNotifyJobData>,
  deps: DepsNotifyDeps,
): Promise<DepsNotifyOutcome> => {
  const { data } = job;
  const { prisma } = deps;
  const ctx = {
    queue: DEPS_QUEUE_NAMES.notify,
    jobId: job.id,
    ruleId: data.ruleId,
    projectId: data.projectId,
    kind: data.kind,
  };
  const skip = (reason: DepsNotifySkipReason): DepsNotifyOutcome => {
    log.info(
      { ...ctx, reason },
      `rule ${data.ruleId} / project ${data.projectId} (${data.kind}): skipped (${reason})`,
    );
    return { status: "SKIPPED", reason };
  };
  const enabled = deps.loadDepsEnabled
    ? await deps.loadDepsEnabled()
    : await loadDepsEnabled(prisma);
  if (!enabled) {
    return skip("DISABLED");
  }

  const target = await validateNotifyTarget(prisma, data, skip);
  if (!target.ok) {
    return target.outcome;
  }
  const { rule, project } = target;

  let updates: DependencyUpdateInput[];
  let pullRequest: PullRequestPayload | null = null;

  if (data.kind === "digest") {
    updates = await loadDigestUpdates(prisma, project, data.updateIds);
    if (updates.length === 0) {
      return skip("NOTHING_LEFT");
    }
  } else {
    if (data.event !== "access_lost" && project.updateMode === "NOTIFY") {
      return skip("MODE_CHANGED");
    }
    const prPayload = await loadPrPayload(prisma, project.id, data);
    if (prPayload.status === "gone") {
      return skip("PULL_REQUEST_GONE");
    }
    ({ updates, pullRequest } = prPayload);
  }

  return await deliverNotification({ job, deps, rule, project, updates, pullRequest, skip, ctx });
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
