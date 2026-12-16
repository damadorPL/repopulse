import { UnrecoverableError } from "bullmq";
import { describe, expect, it, vi } from "vitest";

import { NotificationDeliveryError } from "@repopulse/notifications";
import type { dispatchDependencyNotification } from "@repopulse/notifications";
import { depsNotifyJobId } from "@repopulse/queue";
import type { DepsNotifyJobData } from "@repopulse/queue";

import { createFakePrisma, seed } from "../testing/fake-prisma.js";
import { job } from "../testing/fixtures.js";
import { processDepsNotify } from "./deps-notify.processor.js";
import { passesDependencyNotificationLevel } from "./notify-jobs.js";

const setup = (
  options: {
    rule?: Record<string, unknown>;
    project?: Record<string, unknown>;
    depsEnabled?: boolean;
  } = {},
) => {
  const prisma = createFakePrisma();
  seed(prisma, {
    project: { updateMode: "MANUAL_PR", ...options.project },
    ...(options.depsEnabled === false ? { depsEnabled: false } : {}),
  });
  prisma.notificationRule.rows.push({
    id: "r1",
    userId: "u1",
    tagId: null,
    channel: "DISCORD_WEBHOOK",
    destinationUrl: "https://discord.com/api/webhooks/1/x",
    enabled: true,
    events: ["DEPENDENCY_UPDATES", "DEPENDENCY_PULL_REQUESTS"],
    ...options.rule,
  });
  prisma.dependencyManifest.rows.push({
    id: "m1",
    projectId: "p1",
    path: "package.json",
    ecosystem: "NPM",
  });
  prisma.dependencyUpdate.rows.push(
    {
      id: "d1",
      projectId: "p1",
      manifestId: "m1",
      name: "react",
      status: "OUTDATED",
      currentVersion: "18.2.0",
      targetVersion: "19.0.0",
      level: "MAJOR",
    },
    {
      id: "d2",
      projectId: "p1",
      manifestId: "m1",
      name: "lodash",
      status: "OUTDATED",
      currentVersion: "4.17.0",
      targetVersion: "4.17.21",
      level: "PATCH",
    },
  );
  prisma.dependencyPullRequest.rows.push({
    id: "pr1",
    projectId: "p1",
    groupKey: "all",
    number: 3,
    htmlUrl: "https://github.com/acme/widget/pull/3",
    state: "OPEN",
    headSha: "h",
    targets: ["package.json#react@19.0.0"],
  });
  const dispatch = vi.fn<typeof dispatchDependencyNotification>(async ({ rule }) => ({
    channel: rule.channel,
    destination: "discord.com/••••",
    status: 204,
  }));
  return {
    prisma,
    deps: { prisma: prisma as never, dispatch, appBaseUrl: "https://pulse.example.com" },
    dispatch,
  };
};

const digest = (updateIds = ["d1", "d2"]): DepsNotifyJobData => ({
  ruleId: "r1",
  projectId: "p1",
  kind: "digest",
  scanId: "s1",
  updateIds,
});
const prEvent = (event: "opened" | "access_lost" = "opened"): DepsNotifyJobData => ({
  ruleId: "r1",
  projectId: "p1",
  kind: "pull_request",
  prId: "pr1",
  event,
  dedupKey: "h",
});

describe(processDepsNotify, () => {
  it("delivers a digest with the updates still at or above the level", async () => {
    const { deps, dispatch } = setup();
    await expect(processDepsNotify(job(digest()), deps)).resolves.toStrictEqual({
      status: "SENT",
      channel: "DISCORD_WEBHOOK",
      destination: "discord.com/••••",
    });
    const firstCall = dispatch.mock.calls.at(0);
    if (firstCall === undefined) {
      throw new Error("Expected dispatch call");
    }
    const [input, options] = firstCall;
    expect(input).toMatchObject({
      kind: "digest",
      project: {
        fullName: "acme/widget",
        url: "https://pulse.example.com/dependencies/acme/widget",
        htmlUrl: "https://github.com/acme/widget",
      },
      updates: [
        {
          name: "react",
          from: "18.2.0",
          to: "19.0.0",
          level: "MAJOR",
          manifest: "package.json",
          ecosystem: "NPM",
        },
      ],
      user: null,
    });
    expect(options).toMatchObject({
      smtp: null,
      appBaseUrl: "https://pulse.example.com",
      idempotencyKey: depsNotifyJobId(digest()),
    });
  });

  it("deduplicates already-sent notifications via NotificationDelivery and releases claims on failure", async () => {
    const { deps, dispatch, prisma } = setup();
    const payload = digest();
    const deliveryId = depsNotifyJobId(payload);

    await expect(
      processDepsNotify(Object.assign(job(payload), { id: deliveryId }), deps),
    ).resolves.toMatchObject({
      status: "SENT",
    });
    expect(prisma.notificationDelivery.rows).toStrictEqual([
      expect.objectContaining({ id: deliveryId, status: "SENT" }),
    ]);

    await expect(
      processDepsNotify(Object.assign(job(payload), { id: deliveryId }), deps),
    ).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "ALREADY_SENT",
    });
    expect(dispatch).toHaveBeenCalledOnce();

    // Active SENDING lease throws so BullMQ retries rather than skipping or double-sending.
    const secondPayload = prEvent("opened");
    const secondId = depsNotifyJobId(secondPayload);
    prisma.notificationDelivery.rows.push({
      id: secondId,
      status: "SENDING",
      claimedAt: new Date(),
      sentAt: null,
    });
    await expect(
      processDepsNotify(Object.assign(job(secondPayload), { id: secondId }), deps),
    ).rejects.toThrow("already in progress");
  });

  it("loads user email only for EMAIL_INSTANT without an explicit destination", async () => {
    const { deps, dispatch, prisma } = setup({
      rule: { channel: "EMAIL_INSTANT", destinationUrl: null },
    });
    prisma.instanceSettings.rows[0] = {
      ...prisma.instanceSettings.rows[0],
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      smtpFrom: "noreply@example.com",
      smtpUser: null,
      smtpPasswordEncrypted: null,
    };
    await processDepsNotify(job(digest()), deps);
    expect(dispatch.mock.calls.at(0)?.[0]).toMatchObject({ user: { email: "dev@example.com" } });
  });

  it("delivers PR events with the PR's targets", async () => {
    const { deps, dispatch } = setup();
    await processDepsNotify(job(prEvent()), deps);
    expect(dispatch.mock.calls.at(0)?.[0]).toMatchObject({
      kind: "pull_request",
      pullRequest: { event: "opened", number: 3, url: "https://github.com/acme/widget/pull/3" },
      updates: [{ name: "react", from: "18.2.0", to: "19.0.0", manifest: "package.json" }],
    });
  });

  it.each([
    ["DISABLED", { depsEnabled: false }],
    ["RULE_DISABLED", { rule: { enabled: false } }],
    ["EVENT_DISABLED", { rule: { events: ["RELEASES"] } }],
    ["TAG_SCOPED", { rule: { tagId: "t1" } }],
    ["UNSUPPORTED_CHANNEL", { rule: { channel: "IN_APP" } }],
    ["RULE_GONE", { rule: { userId: "someone-else" } }],
    ["NOTIFICATION_LEVEL", { project: { notificationLevel: "NONE" } }],
  ] as const)("skips with %s", async (reason, options) => {
    const { deps, dispatch } = setup(options);
    await expect(processDepsNotify(job(digest()), deps)).resolves.toStrictEqual({
      status: "SKIPPED",
      reason,
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("skips a digest whose updates are gone or below the level now", async () => {
    const { deps } = setup({ project: { notificationLevel: "MAJOR_ONLY" } });
    await expect(processDepsNotify(job(digest(["d2"])), deps)).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "NOTHING_LEFT",
    });
  });

  it("skips PR events after a switch to notify-only, except access_lost", async () => {
    const { deps, dispatch } = setup({ project: { updateMode: "NOTIFY" } });
    await expect(processDepsNotify(job(prEvent("opened")), deps)).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "MODE_CHANGED",
    });
    await expect(processDepsNotify(job(prEvent("access_lost")), deps)).resolves.toMatchObject({
      status: "SENT",
    });
    expect(dispatch.mock.calls.at(0)?.[0].pullRequest).toMatchObject({ event: "access_lost" });
  });

  it("fails permanently on a permanent delivery error or unreadable SMTP password, retries transient ones, and skips PROJECT_GONE / PULL_REQUEST_GONE", async () => {
    const { deps, dispatch } = setup();
    dispatch.mockRejectedValueOnce(
      new NotificationDeliveryError("Discord rejected the webhook (HTTP 404).", {
        permanent: true,
      }),
    );
    await expect(processDepsNotify(job(digest()), deps)).rejects.toBeInstanceOf(UnrecoverableError);
    dispatch.mockRejectedValueOnce(new NotificationDeliveryError("HTTP 502", { permanent: false }));
    await expect(processDepsNotify(job(digest()), deps)).rejects.not.toBeInstanceOf(
      UnrecoverableError,
    );

    //PROJECT_GONE and PULL_REQUEST_GONE skip reasons
    await expect(
      processDepsNotify(job({ ...digest(), projectId: "missing-project" }), deps),
    ).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "PROJECT_GONE",
    });
    await expect(
      processDepsNotify(job({ ...prEvent("opened"), prId: "missing-pr" }), deps),
    ).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "PULL_REQUEST_GONE",
    });

    // PR belonging to another projectId -> skipped as PULL_REQUEST_GONE without dispatching
    const crossProject = setup();
    crossProject.prisma.dependencyPullRequest.rows.push({
      id: "other-pr",
      projectId: "other-project",
      groupKey: "all",
      branch: "repopulse/deps/all",
      number: 99,
      htmlUrl: "https://github.com/other/repo/pull/99",
      state: "OPEN",
      headSha: "deadbeef",
      targets: [],
      openedAt: new Date("2026-11-05T10:00:00Z"),
      closedAt: null,
    });
    await expect(
      processDepsNotify(job({ ...prEvent("opened"), prId: "other-pr" }), crossProject.deps),
    ).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "PULL_REQUEST_GONE",
    });
    expect(crossProject.dispatch).not.toHaveBeenCalled();

    // SmtpPasswordUnreadableError on EMAIL_INSTANT channel -> permanent failure -> UnrecoverableError
    const emailCtx = setup({ rule: { channel: "EMAIL_INSTANT", destinationUrl: null } });
    emailCtx.prisma.instanceSettings.rows[0] = {
      ...emailCtx.prisma.instanceSettings.rows[0],
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      smtpFrom: "noreply@example.com",
      smtpUser: "user",
      smtpPasswordEncrypted: "corrupt-ciphertext",
    };
    await expect(processDepsNotify(job(digest()), emailCtx.deps)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });
});

describe(passesDependencyNotificationLevel, () => {
  it.each([
    ["ALL", "PATCH", true],
    ["MINOR_AND_UP", "MINOR", true],
    ["MINOR_AND_UP", "PATCH", false],
    ["MINOR_AND_UP", "PRERELEASE", false],
    ["MAJOR_ONLY", "MINOR", false],
    ["MAJOR_ONLY", "MAJOR", true],
    ["NONE", "MAJOR", false],
    ["MINOR_AND_UP", null, false],
  ] as const)("for level %s and update %s returns %s", (level, updateLevel, expected) => {
    expect(passesDependencyNotificationLevel(level, updateLevel)).toBe(expected);
  });
});
