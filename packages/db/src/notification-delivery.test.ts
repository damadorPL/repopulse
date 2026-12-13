import { describe, expect, it, vi } from "vitest";

import {
  claimNotificationDelivery,
  markNotificationDeliverySent,
  NOTIFICATION_DELIVERY_LEASE_MS,
  releaseNotificationDelivery,
} from "./notification-delivery.js";
import type { NotificationDeliveryClient } from "./notification-delivery.js";

interface Row {
  id: string;
  status: "SENDING" | "SENT";
  claimedAt: Date;
  sentAt: Date | null;
}

const createFakeClient = (initial: Row[] = []): NotificationDeliveryClient & { rows: Row[] } => {
  const rows = [...initial];
  return {
    rows,
    notificationDelivery: {
      createMany: vi.fn(async ({ data, skipDuplicates }) => {
        const items = Array.isArray(data) ? data : [data];
        let count = 0;
        for (const item of items) {
          const exists = rows.some((row) => row.id === item.id);
          if (exists && skipDuplicates === true) {
            continue;
          }
          rows.push({
            id: item.id,
            status: (item.status ?? "SENDING") as "SENDING" | "SENT",
            claimedAt: item.claimedAt instanceof Date ? item.claimedAt : new Date(),
            sentAt: item.sentAt instanceof Date ? item.sentAt : null,
          });
          count += 1;
        }
        return { count };
      }),
      updateMany: vi.fn(async ({ where, data }) => {
        let count = 0;
        for (const row of rows) {
          if (where?.id !== undefined && row.id !== where.id) {
            continue;
          }
          if (where?.status !== undefined && row.status !== where.status) {
            continue;
          }
          if (
            where?.claimedAt !== undefined &&
            typeof where.claimedAt === "object" &&
            where.claimedAt !== null &&
            "lt" in where.claimedAt &&
            where.claimedAt.lt instanceof Date &&
            !(row.claimedAt < where.claimedAt.lt)
          ) {
            continue;
          }
          if (data.status !== undefined) {
            row.status = data.status as "SENDING" | "SENT";
          }
          if (data.claimedAt instanceof Date) {
            row.claimedAt = data.claimedAt;
          }
          if (data.sentAt instanceof Date) {
            row.sentAt = data.sentAt;
          }
          count += 1;
        }
        return { count };
      }),
      findUnique: vi.fn(async ({ where }) => {
        const row = rows.find((item) => item.id === where.id);
        return row ? { status: row.status } : null;
      }),
      deleteMany: vi.fn(async ({ where }) => {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const row = rows[i];
          if (!row) {
            continue;
          }
          if (where?.id !== undefined && row.id !== where.id) {
            continue;
          }
          if (where?.status !== undefined && row.status !== where.status) {
            continue;
          }
          rows.splice(i, 1);
        }
        return { count: before - rows.length };
      }),
    } as unknown as NotificationDeliveryClient["notificationDelivery"],
  };
};

describe("notificationDelivery ledger", () => {
  const t0 = new Date("2026-12-13T12:00:00.000Z");

  it("claims a fresh delivery, rejects active duplicates, and skips once SENT", async () => {
    const client = createFakeClient();

    await expect(claimNotificationDelivery(client, "notify-r1-rel1", t0)).resolves.toBe("CLAIMED");
    await expect(
      claimNotificationDelivery(client, "notify-r1-rel1", new Date(t0.getTime() + 5000)),
    ).resolves.toBe("IN_PROGRESS");

    await markNotificationDeliverySent(client, "notify-r1-rel1", new Date(t0.getTime() + 6000));
    await expect(
      claimNotificationDelivery(
        client,
        "notify-r1-rel1",
        new Date(t0.getTime() + NOTIFICATION_DELIVERY_LEASE_MS + 10_000),
      ),
    ).resolves.toBe("ALREADY_SENT");
  });

  it("reclaims a stale SENDING lease and allows release on failure", async () => {
    const client = createFakeClient([
      { id: "notify-r1-rel2", status: "SENDING", claimedAt: t0, sentAt: null },
    ]);

    const afterLease = new Date(t0.getTime() + NOTIFICATION_DELIVERY_LEASE_MS + 1);
    await expect(claimNotificationDelivery(client, "notify-r1-rel2", afterLease)).resolves.toBe(
      "CLAIMED",
    );

    await releaseNotificationDelivery(client, "notify-r1-rel2");
    expect(client.rows).toHaveLength(0);

    await expect(claimNotificationDelivery(client, "notify-r1-rel2", afterLease)).resolves.toBe(
      "CLAIMED",
    );
  });

  it("retries insert when a concurrent release deleted the row mid-claim", async () => {
    const client = createFakeClient([
      { id: "notify-r1-rel3", status: "SENDING", claimedAt: t0, sentAt: null },
    ]);
    const originalFindUnique = client.notificationDelivery.findUnique;
    client.notificationDelivery.findUnique = vi.fn(async (args) => {
      client.rows.length = 0;
      return await originalFindUnique(args);
    }) as typeof client.notificationDelivery.findUnique;

    await expect(claimNotificationDelivery(client, "notify-r1-rel3", t0)).resolves.toBe("CLAIMED");
    expect(client.rows).toHaveLength(1);
  });
});
