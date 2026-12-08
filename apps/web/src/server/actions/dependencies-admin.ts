"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { INSTANCE_SETTINGS_ID, prisma } from "@repopulse/db";
import { SCAN_INTERVAL_HOURS } from "@repopulse/deps/limits";
import type { ScanIntervalHours } from "@repopulse/deps/limits";

import { invalidInput, ok, toActionError } from "@/server/action-result";
import type { ActionResult } from "@/server/action-result";
import { invalidateDepsEnabledCache } from "@/server/deps-enabled-cache";
import { getSuperAdminOrThrow } from "@/server/session";

const enabledInput = z.strictObject({ enabled: z.boolean({ error: "Choose on or off" }) });
const scanIntervalInput = z.strictObject({
  scanIntervalHours: z
    .number({ error: "Choose a check interval" })
    .int()
    .refine(
      (value): value is ScanIntervalHours =>
        (SCAN_INTERVAL_HOURS as readonly number[]).includes(value),
      {
        message: "Choose a check interval",
      },
    ),
});

/**
 * Admin → Dependencies: turns the Dependencies module on or off for the whole instance. While off, the
 * sidebar link is hidden, `/dependencies` says so, and `deps-worker` schedules no scans. Projects and
 * their settings are kept.
 */
export const setDepsEnabledAction = async (input: {
  enabled: boolean;
}): Promise<ActionResult<{ enabled: boolean }>> => {
  try {
    await getSuperAdminOrThrow();
    const parsed = enabledInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { enabled } = parsed.data;

    await prisma.instanceSettings.upsert({
      where: { id: INSTANCE_SETTINGS_ID },
      create: { id: INSTANCE_SETTINGS_ID, depsEnabled: enabled },
      update: { depsEnabled: enabled },
    });
    invalidateDepsEnabledCache();
    revalidatePath("/admin/dependencies");
    revalidatePath("/admin");
    // The sidebar link lives in the dashboard layout.
    revalidatePath("/", "layout");
    return ok({ enabled });
  } catch (error) {
    return toActionError(error, "setDepsEnabledAction");
  }
};

/**
 * Admin → Dependencies: sets the default check interval (in hours) for newly added dependency projects.
 * Existing projects keep their own `scanIntervalHours`.
 */
export const setDepsDefaultScanIntervalAction = async (input: {
  scanIntervalHours: number;
}): Promise<ActionResult<{ scanIntervalHours: ScanIntervalHours }>> => {
  try {
    await getSuperAdminOrThrow();
    const parsed = scanIntervalInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { scanIntervalHours } = parsed.data;

    await prisma.instanceSettings.upsert({
      where: { id: INSTANCE_SETTINGS_ID },
      create: { id: INSTANCE_SETTINGS_ID, depsDefaultScanIntervalHours: scanIntervalHours },
      update: { depsDefaultScanIntervalHours: scanIntervalHours },
    });
    revalidatePath("/admin/dependencies");
    return ok({ scanIntervalHours });
  } catch (error) {
    return toActionError(error, "setDepsDefaultScanIntervalAction");
  }
};
