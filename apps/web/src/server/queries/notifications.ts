import { prisma } from "@repopulse/db";
import type { NotificationChannel, NotificationEvent } from "@repopulse/db";
import { maskDestination } from "@repopulse/notifications/channels";

import { normalizeEvents } from "@/lib/notification-events";
import type { TagPill } from "@/server/queries/feed";

/** Most rules a user can have; keeps fan-out and the settings page bounded. */
export const MAX_NOTIFICATION_RULES = 25;

/** A rule as the settings page sees it. The destination is masked: webhook URLs carry secrets. */
export interface NotificationRuleView {
  id: string;
  channel: NotificationChannel;
  destination: string;
  usesAccountEmail: boolean;
  tag: TagPill | null;
  onlyMajorReleases: boolean;
  /** What the rule fires for, in `NOTIFICATION_EVENTS` order. */
  events: NotificationEvent[];
  enabled: boolean;
  createdAt: Date;
}

export const notificationRuleSelect = {
  id: true,
  channel: true,
  destinationUrl: true,
  onlyMajorReleases: true,
  events: true,
  enabled: true,
  createdAt: true,
  tag: { select: { id: true, name: true, slug: true, colorHex: true } },
} as const;

export const toNotificationRuleView = (rule: {
  id: string;
  channel: NotificationChannel;
  destinationUrl: string | null;
  onlyMajorReleases: boolean;
  events: NotificationEvent[];
  enabled: boolean;
  createdAt: Date;
  tag: TagPill | null;
}): NotificationRuleView => {
  const { destinationUrl, ...rest } = rule;
  return {
    ...rest,
    events: normalizeEvents(rule.events),
    destination: maskDestination(rule.channel, destinationUrl),
    usesAccountEmail:
      rule.channel === "EMAIL_INSTANT" && (destinationUrl === null || destinationUrl === ""),
  };
};

export const getNotificationRules = async (userId: string): Promise<NotificationRuleView[]> => {
  const rules = await prisma.notificationRule.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    select: notificationRuleSelect,
  });
  return rules.map(toNotificationRuleView);
};
