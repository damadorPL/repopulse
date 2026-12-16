import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { NextRequest } from "next/server";

import { encryptToken, prisma } from "@repopulse/db";
import { convertAppManifest } from "@repopulse/github";

import { getCurrentUserOrThrow, UnauthorizedError } from "@/lib/auth";
import {
  completeManifestCallback,
  GITHUB_APP_MANIFEST_STATE_IDENTIFIER,
  GITHUB_APP_STATE_COOKIE,
  githubAppStateCookieOptions,
  hashManifestState,
  saveConvertedApp,
} from "@/server/github-app";

/**
 * GET /api/github-app/manifest/callback?code=…&state=…: GitHub sends the super admin here after
 * creating the App from the manifest (Admin → GitHub App). Super admin only (404 for everyone else).
 * The `state` must match the httpOnly cookie set by `startGitHubAppManifestAction`; the cookie is
 * single-use and cleared here. The code is exchanged for the App's credentials, which are stored
 * encrypted, then the browser goes back to the admin page with `?created=1` or `?error=<code>`.
 */
const authorizeSuperAdmin = async (): Promise<boolean> => {
  try {
    const { isSuperAdmin } = await getCurrentUserOrThrow(true);
    return isSuperAdmin;
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) {
      throw error;
    }
    redirect("/login");
  }
};

export const GET = async (request: NextRequest): Promise<Response> => {
  if (!(await authorizeSuperAdmin())) {
    notFound();
  }

  const cookieStore = await cookies();
  const cookieState = cookieStore.get(GITHUB_APP_STATE_COOKIE)?.value;
  // Single use: cleared whatever the outcome (same path and flags as when it was set).
  cookieStore.set(GITHUB_APP_STATE_COOKIE, "", githubAppStateCookieOptions(0));

  const params = request.nextUrl.searchParams;
  const target = await completeManifestCallback(
    { code: params.get("code"), state: params.get("state"), cookieState },
    {
      consumeState: async (state) => {
        const { count } = await prisma.verification.deleteMany({
          where: {
            identifier: GITHUB_APP_MANIFEST_STATE_IDENTIFIER,
            value: hashManifestState(state),
            expiresAt: { gt: new Date() },
          },
        });
        return count === 1;
      },
      preflight: async () => {
        encryptToken("preflight");
        await prisma.$queryRaw`SELECT 1`;
      },
      convert: async (code) => await convertAppManifest(code),
      save: saveConvertedApp,
    },
  );
  redirect(target);
};
