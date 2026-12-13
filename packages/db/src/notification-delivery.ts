import type { PrismaClient } from "./generated/prisma/client.js";

export type NotificationDeliveryClient = Pick<PrismaClient, "notificationDelivery">;

/** Lease duration for an active delivery claim before a crashed worker's lock can be reclaimed. */
export const NOTIFICATION_DELIVERY_LEASE_MS = 90_000;

export type ClaimNotificationDeliveryResult = "CLAIMED" | "ALREADY_SENT" | "IN_PROGRESS";

/**
 * Atomically claims a notification delivery ledger entry keyed by deterministic BullMQ job ID.
 * Uses standard Prisma operations so it works identically on Postgres and in-memory test fakes.
 */
export const claimNotificationDelivery = async (
  prisma: NotificationDeliveryClient,
  id: string,
  now = new Date(),
  leaseMs = NOTIFICATION_DELIVERY_LEASE_MS,
): Promise<ClaimNotificationDeliveryResult> => {
  const inserted = await prisma.notificationDelivery.createMany({
    data: [{ id, status: "SENDING", claimedAt: now }],
    skipDuplicates: true,
  });
  if (inserted.count > 0) {
    return "CLAIMED";
  }

  const staleBefore = new Date(now.getTime() - leaseMs);
  const reclaimed = await prisma.notificationDelivery.updateMany({
    where: { id, status: "SENDING", claimedAt: { lt: staleBefore } },
    data: { claimedAt: now },
  });
  if (reclaimed.count > 0) {
    return "CLAIMED";
  }

  const existing = await prisma.notificationDelivery.findUnique({
    where: { id },
    select: { status: true },
  });
  if (existing?.status === "SENT") {
    return "ALREADY_SENT";
  }
  if (existing?.status === "SENDING") {
    return "IN_PROGRESS";
  }

  const retriedInsert = await prisma.notificationDelivery.createMany({
    data: [{ id, status: "SENDING", claimedAt: now }],
    skipDuplicates: true,
  });
  return retriedInsert.count > 0 ? "CLAIMED" : "IN_PROGRESS";
};

/** Marks a claimed notification delivery as durably sent. */
export const markNotificationDeliverySent = async (
  prisma: NotificationDeliveryClient,
  id: string,
  now = new Date(),
): Promise<void> => {
  await prisma.notificationDelivery.updateMany({
    where: { id },
    data: { status: "SENT", sentAt: now },
  });
};

/** Releases an in-flight `SENDING` claim on failure so BullMQ retries can re-attempt delivery. */
export const releaseNotificationDelivery = async (
  prisma: NotificationDeliveryClient,
  id: string,
): Promise<void> => {
  await prisma.notificationDelivery.deleteMany({
    where: { id, status: "SENDING" },
  });
};
