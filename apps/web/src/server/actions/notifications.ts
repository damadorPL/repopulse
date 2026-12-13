"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { prisma, SmtpPasswordUnreadableError } from "@repopulse/db";
import {
  buildTestRelease,
  dispatchNotification,
  isDeliverableChannel,
  isNotificationDeliveryError,
  resolveAppBaseUrl,
} from "@repopulse/notifications";
import { CHANNEL_INFO, DELIVERABLE_CHANNELS } from "@repopulse/notifications/channels";

import { getCurrentUserOrThrow } from "@/lib/auth";
import { normalizeEvents, validateEventsForScope } from "@/lib/notification-events";
import type { NotificationEventValue } from "@/lib/notification-events";
import { notificationEventsSchema } from "@/lib/notification-events-schema";
import {
  fail,
  invalidInput,
  isForeignKeyConstraintError,
  ok,
  toActionError,
} from "@/server/action-result";
import type { ActionResult } from "@/server/action-result";
import { createCooldown } from "@/server/cooldown";
import { normalizeDestination } from "@/server/notification-destination";
import {
  MAX_NOTIFICATION_RULES,
  notificationRuleSelect,
  toNotificationRuleView,
} from "@/server/queries/notifications";
import type { NotificationRuleView } from "@/server/queries/notifications";
import { getSmtpConfig, isSmtpConfigured } from "@/server/smtp-settings";

const SETTINGS_PATH = "/settings/notifications";
/** "Send Test" cooldown per rule, so the button can't be used to flood a channel or an inbox. */
const TEST_COOLDOWN_MS = 10_000;

const id = z.string().min(1).max(64);
const createInput = z.strictObject({
  tagId: id.nullable(),
  channel: z.enum(DELIVERABLE_CHANNELS, "Choose a channel"),
  destinationUrl: z
    .string()
    .max(2048, "The destination can be at most 2048 characters")
    .default(""),
  onlyMajorReleases: z.boolean(),
  events: notificationEventsSchema,
});
const toggleInput = z.object({ ruleId: id, enabled: z.boolean() });
const updateInput = z
  .strictObject({
    ruleId: id,
    tagId: id.nullable().optional(),
    destinationUrl: z
      .string()
      .max(2048, "The destination can be at most 2048 characters")
      .optional(),
    onlyMajorReleases: z.boolean().optional(),
    events: notificationEventsSchema.optional(),
  })
  .refine(
    (value) =>
      Object.entries<unknown>(value).some(
        ([key, field]) => key !== "ruleId" && field !== undefined,
      ),
    "Nothing to update.",
  );
const ruleInput = z.object({ ruleId: id });

const ruleTestCooldown = createCooldown(TEST_COOLDOWN_MS);

export const createNotificationRuleAction = async (input: {
  tagId: string | null;
  channel: string;
  destinationUrl: string;
  onlyMajorReleases: boolean;
  events: NotificationEventValue[];
}): Promise<ActionResult<NotificationRuleView>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = createInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { tagId, channel, onlyMajorReleases, events } = parsed.data;
    const scopeError = validateEventsForScope(events, tagId !== null);
    if (scopeError !== null) {
      return fail("INVALID_INPUT", scopeError);
    }

    const smtpConfigured = channel === "EMAIL_INSTANT" ? await isSmtpConfigured() : false;
    const destination = await normalizeDestination(channel, parsed.data.destinationUrl, {
      smtpConfigured,
    });
    if (!destination.ok) {
      return destination;
    }

    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      const count = await tx.notificationRule.count({ where: { userId: user.id } });
      if (count >= MAX_NOTIFICATION_RULES) {
        return fail(
          "CONFLICT",
          `You can have at most ${MAX_NOTIFICATION_RULES} notification rules. Delete one first.`,
        );
      }
      const existing = await tx.notificationRule.findFirst({
        where: {
          userId: user.id,
          channel,
          destinationUrl: destination.data,
          tagId,
          onlyMajorReleases,
          events: { equals: events },
        },
        select: { id: true },
      });
      if (existing) {
        return fail("CONFLICT", "An identical notification rule already exists.");
      }
      if (tagId !== null) {
        const tag = await tx.tag.findFirst({
          where: { id: tagId, userId: user.id },
          select: { id: true },
        });
        if (!tag) {
          return fail("NOT_FOUND", "That tag no longer exists. Refresh and try again.");
        }
      }

      const rule = await tx.notificationRule.create({
        data: {
          userId: user.id,
          tagId,
          channel,
          destinationUrl: destination.data,
          onlyMajorReleases,
          events,
          enabled: true,
        },
        select: notificationRuleSelect,
      });
      return ok(toNotificationRuleView(rule));
    });
    if (!result.ok) {
      return result;
    }
    revalidatePath(SETTINGS_PATH);
    return result;
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      return fail("NOT_FOUND", "That tag no longer exists. Refresh and try again.");
    }
    return toActionError(error, "createNotificationRuleAction");
  }
};

export const toggleNotificationRuleAction = async (input: {
  ruleId: string;
  enabled: boolean;
}): Promise<ActionResult<{ ruleId: string; enabled: boolean }>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = toggleInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { ruleId, enabled } = parsed.data;

    const { count } = await prisma.notificationRule.updateMany({
      where: { id: ruleId, userId: user.id },
      data: { enabled },
    });
    if (count === 0) {
      return fail("NOT_FOUND", "Notification rule not found.");
    }
    revalidatePath(SETTINGS_PATH);
    return ok({ ruleId, enabled });
  } catch (error) {
    return toActionError(error, "toggleNotificationRuleAction");
  }
};

/**
 * Updates a notification rule's tag scope, destination, major-release filter, and/or events.
 * Jobs already queued re-check the rule's fields before sending.
 */
export const updateNotificationRuleAction = async (input: {
  ruleId: string;
  tagId?: string | null;
  destinationUrl?: string;
  onlyMajorReleases?: boolean;
  events?: NotificationEventValue[];
}): Promise<ActionResult<NotificationRuleView>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = updateInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { ruleId, tagId, destinationUrl, onlyMajorReleases, events } = parsed.data;

    let nextDestinationUrl: string | null | undefined;
    if (destinationUrl !== undefined) {
      const existing = await prisma.notificationRule.findFirst({
        where: { id: ruleId, userId: user.id },
        select: { id: true, channel: true },
      });
      if (!existing) {
        return fail("NOT_FOUND", "Notification rule not found.");
      }
      if (!isDeliverableChannel(existing.channel)) {
        return fail("INVALID_INPUT", "This rule's channel cannot be edited.");
      }
      const smtpConfigured =
        existing.channel === "EMAIL_INSTANT" ? await isSmtpConfigured() : false;
      const normalized = await normalizeDestination(existing.channel, destinationUrl, {
        smtpConfigured,
      });
      if (!normalized.ok) {
        return normalized;
      }
      nextDestinationUrl = normalized.data;
    }

    const result = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "NotificationRule" WHERE id = ${ruleId} AND "userId" = ${user.id} FOR UPDATE
      `;
      if (locked.length === 0) {
        return fail("NOT_FOUND", "Notification rule not found.");
      }
      const rule = await tx.notificationRule.findFirst({
        where: { id: ruleId, userId: user.id },
        select: { id: true, channel: true, tagId: true, events: true, onlyMajorReleases: true },
      });
      if (!rule) {
        return fail("NOT_FOUND", "Notification rule not found.");
      }

      const nextTagId = tagId === undefined ? rule.tagId : tagId;
      const nextEvents = events ?? normalizeEvents(rule.events);
      const scopeError = validateEventsForScope(nextEvents, nextTagId !== null);
      if (scopeError !== null) {
        return fail("INVALID_INPUT", scopeError);
      }

      if (tagId !== undefined && tagId !== null) {
        const tag = await tx.tag.findFirst({
          where: { id: tagId, userId: user.id },
          select: { id: true },
        });
        if (!tag) {
          return fail("NOT_FOUND", "That tag no longer exists. Refresh and try again.");
        }
      }

      if (nextDestinationUrl !== undefined && !isDeliverableChannel(rule.channel)) {
        return fail("INVALID_INPUT", "This rule's channel cannot be edited.");
      }

      const data: {
        tagId?: string | null;
        destinationUrl?: string | null;
        onlyMajorReleases?: boolean;
        events?: NotificationEventValue[];
      } = {};
      if (tagId !== undefined) {
        data.tagId = tagId;
      }
      if (nextDestinationUrl !== undefined) {
        data.destinationUrl = nextDestinationUrl;
      }
      if (onlyMajorReleases !== undefined) {
        data.onlyMajorReleases = onlyMajorReleases;
      }
      if (events !== undefined) {
        data.events = events;
      }

      const { count } = await tx.notificationRule.updateMany({
        where: { id: ruleId, userId: user.id },
        data,
      });
      if (count === 0) {
        return fail("NOT_FOUND", "Notification rule not found.");
      }
      const updated = await tx.notificationRule.findFirst({
        where: { id: ruleId, userId: user.id },
        select: notificationRuleSelect,
      });
      if (!updated) {
        return fail("NOT_FOUND", "Notification rule not found.");
      }
      return ok(toNotificationRuleView(updated));
    });
    if (!result.ok) {
      return result;
    }
    revalidatePath(SETTINGS_PATH);
    return result;
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      return fail("NOT_FOUND", "That tag no longer exists. Refresh and try again.");
    }
    return toActionError(error, "updateNotificationRuleAction");
  }
};

/** Already queued jobs of a deleted rule are skipped by the worker (`RULE_GONE`). */
export const deleteNotificationRuleAction = async (input: {
  ruleId: string;
}): Promise<ActionResult<{ ruleId: string }>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = ruleInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }

    const { count } = await prisma.notificationRule.deleteMany({
      where: { id: parsed.data.ruleId, userId: user.id },
    });
    if (count === 0) {
      return fail("NOT_FOUND", "Notification rule not found.");
    }
    ruleTestCooldown.clear(parsed.data.ruleId);
    revalidatePath(SETTINGS_PATH);
    return ok({ ruleId: parsed.data.ruleId });
  } catch (error) {
    return toActionError(error, "deleteNotificationRuleAction");
  }
};

/**
 * Delivers a synthetic `v1.0.0 - RepoPulse Test Release` through the rule's channel right away
 * (not via the queue), so the result can be shown in the UI. Works for disabled rules too, and
 * ignores the rule's filters (tag scope, major-only).
 */
export const sendTestNotificationAction = async (input: {
  ruleId: string;
}): Promise<ActionResult<{ channel: string; destination: string }>> => {
  try {
    const user = await getCurrentUserOrThrow();
    const parsed = ruleInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { ruleId } = parsed.data;

    const rule = await prisma.notificationRule.findFirst({
      where: { id: ruleId, userId: user.id },
      select: {
        id: true,
        channel: true,
        destinationUrl: true,
        onlyMajorReleases: true,
        tag: { select: { name: true, colorHex: true } },
      },
    });
    if (!rule) {
      return fail("NOT_FOUND", "Notification rule not found.");
    }
    if (!isDeliverableChannel(rule.channel)) {
      return fail("INVALID_INPUT", "This rule's channel cannot be tested.");
    }

    const now = Date.now();
    const waitSeconds = ruleTestCooldown.remainingSeconds(ruleId, now);
    if (waitSeconds !== null) {
      return fail("RATE_LIMITED", `Wait ${waitSeconds} s before sending another test.`);
    }
    ruleTestCooldown.mark(ruleId, now);

    const { release, repository } = buildTestRelease(new Date(now));
    try {
      const smtp = rule.channel === "EMAIL_INSTANT" ? await getSmtpConfig() : null;
      const result = await dispatchNotification(
        {
          rule,
          release,
          repository,
          user: { id: user.id, email: user.email, name: user.name },
          test: true,
          readerUrl: `${resolveAppBaseUrl()}${SETTINGS_PATH}`,
        },
        { smtp },
      );
      return ok({ channel: CHANNEL_INFO[rule.channel].label, destination: result.destination });
    } catch (error) {
      if (isNotificationDeliveryError(error) || error instanceof SmtpPasswordUnreadableError) {
        return fail("DELIVERY_FAILED", error.message);
      }
      throw error;
    }
  } catch (error) {
    return toActionError(error, "sendTestNotificationAction");
  }
};
