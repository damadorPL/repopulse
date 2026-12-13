import { UnrecoverableError } from "bullmq";
import type { Job } from "bullmq";
import { describe, expect, it, vi } from "vitest";

import { NotificationDeliveryError } from "@repopulse/notifications";
import type { dispatchNotification } from "@repopulse/notifications";
import type { NotificationJobData } from "@repopulse/queue";

import { processNotification } from "./notification.processor.js";

type SemverType = "MAJOR" | "MINOR" | "PATCH" | "PRERELEASE" | "OTHER";

const RULE = {
  id: "rule1",
  userId: "u1",
  tagId: "critical" as string | null,
  channel: "DISCORD_WEBHOOK" as string,
  destinationUrl: "https://discord.com/api/webhooks/1/secret" as string | null,
  onlyMajorReleases: true,
  enabled: true,
  events: ["RELEASES"] as string[],
  tag: { name: "Critical", colorHex: "#EF4444" } as { name: string; colorHex: string } | null,
};

const releaseRow = (tagName: string, semverType: SemverType) => ({
  id: `rel-${tagName}`,
  repositoryId: "repo1",
  tagName,
  title: tagName,
  bodyMarkdown: "notes",
  htmlUrl: `https://github.com/acme/widget/releases/tag/${tagName}`,
  semverType,
  isPrerelease: false,
  publishedAt: new Date("2026-10-30T12:00:00Z"),
  source: "RELEASE" as const,
  repository: {
    fullName: "acme/widget",
    htmlUrl: "https://github.com/acme/widget",
    avatarUrl: null,
  },
});

const fakePrisma = (options: {
  rule?: Partial<typeof RULE> | null;
  release?: ReturnType<typeof releaseRow> | null;
  user?: { id: string; email: string; name: string } | null;
  subscriptionTags?: string[] | null;
  subscription?: { notificationLevel?: string; snoozedUntil?: Date | null };
  smtpHost?: string | null;
  smtpPasswordEncrypted?: string | null;
  deliveries?: { id: string; status: "SENDING" | "SENT"; claimedAt: Date; sentAt?: Date | null }[];
}) => {
  const deliveries = new Map(
    (options.deliveries ?? []).map((row) => [row.id, { ...row, sentAt: row.sentAt ?? null }]),
  );
  return {
    notificationDelivery: {
      rows: deliveries,
      createMany: vi.fn(
        async ({
          data,
          skipDuplicates,
        }: {
          data: { id: string; status: "SENDING" | "SENT"; claimedAt: Date }[];
          skipDuplicates?: boolean;
        }) => {
          let count = 0;
          for (const item of data) {
            if (skipDuplicates && deliveries.has(item.id)) {
              continue;
            }
            deliveries.set(item.id, { ...item, sentAt: null });
            count += 1;
          }
          return { count };
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string; status?: string; claimedAt?: { lt: Date } };
          data: { status?: "SENDING" | "SENT"; claimedAt?: Date; sentAt?: Date };
        }) => {
          const row = deliveries.get(where.id);
          if (!row) {
            return { count: 0 };
          }
          if (where.status !== undefined && row.status !== where.status) {
            return { count: 0 };
          }
          if (where.claimedAt?.lt !== undefined && !(row.claimedAt < where.claimedAt.lt)) {
            return { count: 0 };
          }
          Object.assign(row, data);
          return { count: 1 };
        },
      ),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = deliveries.get(where.id);
        return row ? { status: row.status } : null;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { id: string; status?: string } }) => {
        const row = deliveries.get(where.id);
        if (!row) {
          return { count: 0 };
        }
        if (where.status !== undefined && row.status !== where.status) {
          return { count: 0 };
        }
        deliveries.delete(where.id);
        return { count: 1 };
      }),
    },
    instanceSettings: {
      findUnique: vi.fn(async () => ({
        smtpHost: options.smtpHost ?? null,
        smtpPort: 587,
        smtpSecure: null,
        smtpUser: null,
        smtpPasswordEncrypted: options.smtpPasswordEncrypted ?? null,
        smtpFrom: null,
      })),
    },
    notificationRule: {
      findUnique: vi.fn(async () => (options.rule === null ? null : { ...RULE, ...options.rule })),
    },
    release: {
      findUnique: vi.fn(async () =>
        options.release === undefined ? releaseRow("v2.0.0", "MAJOR") : options.release,
      ),
    },
    user: {
      findUnique: vi.fn(async () =>
        options.user === undefined
          ? { id: "u1", email: "dev@example.com", name: "Dev" }
          : options.user,
      ),
    },
    userSubscription: {
      findUnique: vi.fn(async () =>
        options.subscriptionTags === null
          ? null
          : {
              tags: (options.subscriptionTags ?? ["critical"]).map((tagId) => ({ tagId })),
              notificationLevel: "ALL",
              snoozedUntil: null,
              ...options.subscription,
            },
      ),
    },
  };
};

const job = (releaseId = "rel-v2.0.0", attemptsMade = 0): Job<NotificationJobData> =>
  ({
    data: { ruleId: "rule1", releaseId, userId: "u1" },
    attemptsMade,
    opts: { attempts: 3 },
  }) as Job<NotificationJobData>;

const delivered = () =>
  vi.fn<typeof dispatchNotification>(async ({ rule }) => ({
    channel: rule.channel,
    destination: "discord.com/api/webhooks/1/secr••••",
    status: 204,
  }));

describe(processNotification, () => {
  it("Slice 05 acceptance: dispatches a Critical + major-only rule for v2.0.0 (MAJOR)", async () => {
    const prisma = fakePrisma({});
    const dispatch = delivered();
    const outcome = await processNotification(job(), { prisma: prisma as never, dispatch });

    expect(outcome).toStrictEqual({
      status: "SENT",
      channel: "DISCORD_WEBHOOK",
      destination: "discord.com/api/webhooks/1/secr••••",
    });
    expect(dispatch).toHaveBeenCalledOnce();
    const firstCall = dispatch.mock.calls.at(0);
    if (!firstCall) {
      throw new Error("expected dispatch call");
    }
    const [input] = firstCall;
    expect({
      tagName: input.release.tagName,
      fullName: input.repository.fullName,
      email: input.user.email,
      tag: input.rule.tag,
    }).toStrictEqual({
      tagName: "v2.0.0",
      fullName: "acme/widget",
      email: "dev@example.com",
      tag: { name: "Critical", colorHex: "#EF4444" },
    });
  });

  it("Slice 05 acceptance: skips the same rule for v2.0.1 (PATCH)", async () => {
    const dispatch = delivered();
    const prisma = fakePrisma({ release: releaseRow("v2.0.1", "PATCH") });
    await expect(
      processNotification(job("rel-v2.0.1"), { prisma: prisma as never, dispatch }),
    ).resolves.toStrictEqual({
      status: "SKIPPED",
      reason: "NOT_MAJOR",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["RULE_GONE", { rule: null }],
    ["RULE_GONE", { rule: { userId: "someone-else" } }],
    ["RULE_GONE", { user: null }],
    ["RULE_DISABLED", { rule: { enabled: false } }],
    ["EVENT_DISABLED", { rule: { events: ["DEPENDENCY_UPDATES", "DEPENDENCY_PULL_REQUESTS"] } }],
    ["RELEASE_GONE", { release: null }],
    ["UNSUPPORTED_CHANNEL", { rule: { channel: "EMAIL_DIGEST" } }],
    ["UNSUBSCRIBED", { subscriptionTags: null }],
    ["TAG_REMOVED", { subscriptionTags: ["other"] }],
    ["SNOOZED", { subscription: { snoozedUntil: new Date(Date.now() + 60_000) } }],
    ["NOTIFICATION_LEVEL", { subscription: { notificationLevel: "NONE" } }],
    [
      "NOTIFICATION_LEVEL",
      {
        rule: { onlyMajorReleases: false },
        release: releaseRow("v2.1.0", "MINOR"),
        subscription: { notificationLevel: "MAJOR_ONLY" },
      },
    ],
    [
      "NOTIFICATION_LEVEL",
      {
        rule: { onlyMajorReleases: false },
        release: releaseRow("v2.0.1", "PATCH"),
        subscription: { notificationLevel: "MINOR_AND_UP" },
      },
    ],
  ] as const)("skips with %s", async (reason, options) => {
    const dispatch = delivered();
    const outcome = await processNotification(job(), {
      prisma: fakePrisma(options as never) as never,
      dispatch,
    });
    expect(outcome).toStrictEqual({ status: "SKIPPED", reason });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("delivers again once a snooze has ended (Slice 07)", async () => {
    const dispatch = delivered();
    const prisma = fakePrisma({
      subscription: {
        snoozedUntil: new Date(Date.now() - 60_000),
        notificationLevel: "MAJOR_ONLY",
      },
    });
    const outcome = await processNotification(job(), { prisma: prisma as never, dispatch });
    expect(outcome.status).toBe("SENT");
  });

  it("delivers untagged rules for any subscription and non-major releases when allowed", async () => {
    const dispatch = delivered();
    const prisma = fakePrisma({
      rule: { tagId: null, tag: null, onlyMajorReleases: false },
      release: releaseRow("v2.0.1", "PATCH"),
      subscriptionTags: [],
    });
    const outcome = await processNotification(job("rel-v2.0.1"), {
      prisma: prisma as never,
      dispatch,
    });
    expect(outcome.status).toBe("SENT");
  });

  it("passes the SMTP settings saved in the UI to email rules only and forwards AbortSignal", async () => {
    const dispatch = delivered();
    const controller = new AbortController();
    const email = fakePrisma({
      rule: { channel: "EMAIL_INSTANT", destinationUrl: null },
      smtpHost: "smtp.example.com",
    });
    await processNotification(job(), {
      prisma: email as never,
      dispatch,
      signal: controller.signal,
    });
    expect(dispatch.mock.calls.at(0)?.at(1)).toMatchObject({
      smtp: { host: "smtp.example.com", port: 587, from: "RepoPulse <repopulse@smtp.example.com>" },
      signal: controller.signal,
    });

    const discord = fakePrisma({});
    await processNotification(job(), { prisma: discord as never, dispatch });
    expect(dispatch.mock.calls.at(1)?.at(1)).toMatchObject({ smtp: null });
    expect(discord.instanceSettings.findUnique).not.toHaveBeenCalled();
  });

  it("turns SmtpPasswordUnreadableError into UnrecoverableError and rethrows generic DB errors", async () => {
    const dispatch = delivered();
    const unreadable = fakePrisma({
      rule: { channel: "EMAIL_INSTANT", destinationUrl: null },
      smtpHost: "smtp.example.com",
      smtpPasswordEncrypted: "not-valid-ciphertext",
    });
    const error = await processNotification(job(), { prisma: unreadable as never, dispatch }).catch(
      (error_: unknown) => error_,
    );
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(dispatch).not.toHaveBeenCalled();

    const dbErr = new Error("connection reset");
    const brokenDb = fakePrisma({ rule: { channel: "EMAIL_INSTANT", destinationUrl: null } });
    brokenDb.instanceSettings.findUnique.mockRejectedValueOnce(dbErr);
    await expect(processNotification(job(), { prisma: brokenDb as never, dispatch })).rejects.toBe(
      dbErr,
    );
  });

  it("turns permanent delivery failures into UnrecoverableError (no retries)", async () => {
    const dispatch = vi.fn<typeof dispatchNotification>(async () => {
      throw new NotificationDeliveryError(
        "Discord rejected the notification: HTTP 404 (Unknown Webhook).",
        {
          permanent: true,
          status: 404,
        },
      );
    });
    const error = await processNotification(job(), {
      prisma: fakePrisma({}) as never,
      dispatch,
    }).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect((error as Error).message).toContain("Unknown Webhook");
  });

  it("rethrows transient failures so BullMQ retries with backoff", async () => {
    const transient = new NotificationDeliveryError(
      "Discord request to discord.com/… timed out after 10 s.",
      {
        permanent: false,
      },
    );
    const dispatch = vi.fn<typeof dispatchNotification>(async () => {
      throw transient;
    });
    const prisma = fakePrisma({});
    await expect(processNotification(job(), { prisma: prisma as never, dispatch })).rejects.toBe(
      transient,
    );
    // SENDING claim is released on failure so the retry can re-claim it.
    expect(prisma.notificationDelivery.rows.size).toBe(0);
  });

  it("passes deterministic idempotencyKey and marks NotificationDelivery as SENT", async () => {
    const prisma = fakePrisma({});
    const dispatch = delivered();

    await processNotification(job(), { prisma: prisma as never, dispatch });

    expect(dispatch.mock.calls.at(0)?.at(1)).toMatchObject({
      idempotencyKey: "notify-rule1-rel-v2.0.0",
    });
    expect(prisma.notificationDelivery.rows.get("notify-rule1-rel-v2.0.0")).toMatchObject({
      status: "SENT",
      sentAt: expect.any(Date),
    });
  });

  it("skips ALREADY_SENT deliveries without dispatching", async () => {
    const dispatch = delivered();
    const prisma = fakePrisma({
      deliveries: [
        {
          id: "notify-rule1-rel-v2.0.0",
          status: "SENT",
          claimedAt: new Date("2026-10-30T12:00:00Z"),
          sentAt: new Date("2026-10-30T12:00:01Z"),
        },
      ],
    });

    await expect(
      processNotification(job(), { prisma: prisma as never, dispatch }),
    ).resolves.toStrictEqual({ status: "SKIPPED", reason: "ALREADY_SENT" });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("throws without releasing the lock when another worker holds an active IN_PROGRESS claim", async () => {
    const dispatch = delivered();
    const prisma = fakePrisma({
      deliveries: [
        {
          id: "notify-rule1-rel-v2.0.0",
          status: "SENDING",
          claimedAt: new Date(),
        },
      ],
    });

    await expect(processNotification(job(), { prisma: prisma as never, dispatch })).rejects.toThrow(
      "Delivery notify-rule1-rel-v2.0.0 is already in progress",
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(prisma.notificationDelivery.deleteMany).not.toHaveBeenCalled();
    expect(prisma.notificationDelivery.rows.get("notify-rule1-rel-v2.0.0")?.status).toBe("SENDING");
  });

  it("returns SENT without retrying if markNotificationDeliverySent fails after dispatch", async () => {
    const dispatch = delivered();
    const prisma = fakePrisma({});
    prisma.notificationDelivery.updateMany.mockRejectedValue(new Error("db hiccup"));

    await expect(
      processNotification(job(), { prisma: prisma as never, dispatch }),
    ).resolves.toStrictEqual({
      status: "SENT",
      channel: "DISCORD_WEBHOOK",
      destination: "discord.com/api/webhooks/1/secr••••",
    });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(prisma.notificationDelivery.deleteMany).not.toHaveBeenCalled();
  });

  it("ignores releaseNotificationDelivery errors when handling dispatch failures", async () => {
    const dispatch = vi.fn<typeof dispatchNotification>(async () => {
      throw new NotificationDeliveryError("HTTP 404", { permanent: true, status: 404 });
    });
    const prisma = fakePrisma({});
    prisma.notificationDelivery.deleteMany.mockRejectedValueOnce(new Error("db down"));

    await expect(
      processNotification(job(), { prisma: prisma as never, dispatch }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
