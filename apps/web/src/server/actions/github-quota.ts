"use server";

import { fail, ok, toActionError } from "@/server/action-result";
import type { ActionResult } from "@/server/action-result";
import { getGitHubQuotaView } from "@/server/queries/github-quota";
import type { GitHubQuotaView } from "@/server/queries/github-quota";
import { getSuperAdminOrThrow } from "@/server/session";

/**
 * Re-reads GitHub API quota for the super admin.
 * Used by the "Refresh" button on the GitHub API quota card in Admin → Release history.
 */
export const refreshGitHubQuotaAction = async (): Promise<ActionResult<GitHubQuotaView>> => {
  try {
    const admin = await getSuperAdminOrThrow();
    const result = await getGitHubQuotaView(admin);
    if (!result.ok) {
      return fail("INTERNAL", result.error);
    }
    return ok(result.data);
  } catch (error) {
    return toActionError(error, "refreshGitHubQuotaAction");
  }
};
