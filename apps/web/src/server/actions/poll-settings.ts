"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";

import { INSTANCE_SETTINGS_ID, prisma } from "@repopulse/db";
import {
  JOB_NAMES,
  POLL_INTERVAL_LIMITS,
  pollScheduleRepeatOpts,
  resolvePollSchedule,
  SCHEDULER_ID,
} from "@repopulse/queue";

import { invalidInput, ok, toActionError } from "@/server/action-result";
import type { ActionResult } from "@/server/action-result";
import { getPollSettingsView } from "@/server/poll-settings";
import type { PollSettingsView } from "@/server/poll-settings";
import { getSchedulerQueue, isRealtimeConfigured, withRedisTimeout } from "@/server/realtime";
import { getSuperAdminOrThrow } from "@/server/session";

const ADMIN_HISTORY_PATH = "/admin/history";

const pollSettingsInput = z.strictObject({
  pollIntervalMinutes: z
    .number()
    .int("Enter a whole number")
    .min(POLL_INTERVAL_LIMITS.min, `At least ${POLL_INTERVAL_LIMITS.min} minutes`)
    .max(POLL_INTERVAL_LIMITS.max, `At most ${POLL_INTERVAL_LIMITS.max} minutes`)
    .nullable(),
});

export type PollSettingsInput = z.input<typeof pollSettingsInput>;

/**
 * Saves the default repository recheck interval (`InstanceSettings.pollIntervalMinutes`, `null`
 * resets to `POLL_INTERVAL_CRON` / default). Updates the BullMQ `repo-scheduler` immediately when
 * Redis is available; otherwise the worker applies the change on its next tick.
 */
export const savePollSettingsAction = async (
  input: PollSettingsInput,
): Promise<ActionResult<PollSettingsView>> => {
  try {
    await getSuperAdminOrThrow();
    const parsed = pollSettingsInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { pollIntervalMinutes } = parsed.data;

    await prisma.instanceSettings.upsert({
      where: { id: INSTANCE_SETTINGS_ID },
      create: { id: INSTANCE_SETTINGS_ID, pollIntervalMinutes },
      update: { pollIntervalMinutes },
    });

    if (isRealtimeConfigured()) {
      try {
        const schedule = resolvePollSchedule(process.env, pollIntervalMinutes);
        await withRedisTimeout(
          getSchedulerQueue().upsertJobScheduler(SCHEDULER_ID, pollScheduleRepeatOpts(schedule), {
            name: JOB_NAMES.scan,
            data: {},
          }),
        );
      } catch (error) {
        after(() => {
          console.warn(
            "[savePollSettingsAction] could not update repo-scheduler in Redis; worker will apply on next tick",
            error,
          );
        });
      }
    }

    revalidatePath(ADMIN_HISTORY_PATH);
    revalidatePath("/admin");
    return ok(await getPollSettingsView());
  } catch (error) {
    return toActionError(error, "savePollSettingsAction");
  }
};
