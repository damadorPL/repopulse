import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { Route } from "next";

import { encryptToken, INSTANCE_SETTINGS_ID, prisma } from "@repopulse/db";
import { GitHubRateLimitError } from "@repopulse/github";
import type { ConvertedAppManifest } from "@repopulse/github";

import type { GitHubAppCallbackError } from "@/lib/github-app";

/**
 * Server-only helpers of Admin → GitHub App. Not a `"use server"` module: nothing
 * here is callable from the browser, so it can be unit-tested and hold the secret-handling code.
 */

export const GITHUB_APP_ADMIN_PATH = "/admin/github-app";

/**
 * The manifest flow's `state`: a random value in an httpOnly cookie, set by `startGitHubAppManifestAction`
 * right before the browser posts the manifest to GitHub, and compared (constant time) by the callback.
 * `sameSite=lax` is enough: GitHub sends the browser back with a top-level GET. The path limits the
 * cookie to the callback route.
 */
export const GITHUB_APP_STATE_COOKIE = "repopulse_github_app_state";
export const GITHUB_APP_MANIFEST_STATE_IDENTIFIER = "github-app-manifest-state";
const GITHUB_APP_STATE_COOKIE_PATH = "/api/github-app/manifest";
const GITHUB_APP_STATE_MAX_AGE_SECONDS = 10 * 60;
export const GITHUB_APP_STATE_MAX_AGE_MS = GITHUB_APP_STATE_MAX_AGE_SECONDS * 1000;

export const hashManifestState = (state: string): string =>
  createHash("sha256").update(state).digest("hex");

export const githubAppStateCookieOptions = (maxAge = GITHUB_APP_STATE_MAX_AGE_SECONDS) => ({
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: GITHUB_APP_STATE_COOKIE_PATH,
  maxAge,
});

export const createManifestState = (): string => randomBytes(32).toString("base64url");

/** Constant-time comparison of the cookie and the `state` query parameter (hashed first, so lengths don't leak). */
export const statesMatch = (
  expected: string | undefined | null,
  received: string | undefined | null,
): boolean => {
  if (
    expected === undefined ||
    expected === null ||
    expected === "" ||
    received === undefined ||
    received === null ||
    received === ""
  ) {
    return false;
  }
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(received).digest();
  return timingSafeEqual(a, b);
};

/** Stores a freshly created App: id, slug, client id, owner, and the encrypted key and webhook secret. */
export const saveConvertedApp = async (
  app: Pick<ConvertedAppManifest, "id" | "slug" | "clientId" | "owner" | "pem" | "webhookSecret">,
): Promise<void> => {
  const data = {
    githubAppId: app.id,
    githubAppSlug: app.slug,
    githubAppClientId: app.clientId,
    githubAppOwner: app.owner,
    githubAppPrivateKeyEncrypted: encryptToken(app.pem),
    githubAppWebhookSecretEncrypted:
      app.webhookSecret !== null && app.webhookSecret !== ""
        ? encryptToken(app.webhookSecret)
        : null,
  };
  await prisma.instanceSettings.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...data },
    update: data,
  });
};

export interface ManifestCallbackInput {
  code: string | null;
  state: string | null;
  cookieState: string | undefined;
}

export interface ManifestCallbackDeps {
  consumeState?: (state: string) => Promise<boolean>;
  preflight?: () => Promise<void>;
  convert: (code: string) => Promise<ConvertedAppManifest>;
  save: (app: ConvertedAppManifest) => Promise<void>;
}

const errorPath = (code: GitHubAppCallbackError): Route =>
  `${GITHUB_APP_ADMIN_PATH}?error=${code}` as Route;

const SAVE_RETRY_DELAYS_MS = [100, 300] as const;

const saveWithRetry = async (
  save: (app: ConvertedAppManifest) => Promise<void>,
  app: ConvertedAppManifest,
): Promise<void> => {
  let attempt = 0;
  while (true) {
    try {
      await save(app);
      return;
    } catch (error) {
      const waitMs = SAVE_RETRY_DELAYS_MS[attempt];
      if (waitMs === undefined) {
        throw error;
      }
      attempt += 1;
      await delay(waitMs);
    }
  }
};

/**
 * The manifest callback after the super admin check: verifies `state`, exchanges the code and stores
 * the App. Returns where to redirect. Never throws, and never puts anything from GitHub's answer
 * (or the error) in the URL: only a fixed error code.
 */
export const completeManifestCallback = async (
  input: ManifestCallbackInput,
  deps: ManifestCallbackDeps,
): Promise<Route> => {
  const state = input.state;
  if (!statesMatch(input.cookieState, state) || state === null || state === "") {
    return errorPath("state");
  }
  if (deps.consumeState) {
    let consumed: boolean;
    try {
      consumed = await deps.consumeState(state);
    } catch (error) {
      console.error(
        "[github-app] could not verify manifest state",
        error instanceof Error ? error.message : error,
      );
      return errorPath("unknown");
    }
    if (!consumed) {
      return errorPath("state");
    }
  }
  const code = input.code?.trim();
  if (code === undefined || code === "") {
    return errorPath("code");
  }
  if (deps.preflight) {
    try {
      await deps.preflight();
    } catch (error) {
      console.error(
        "[github-app] manifest callback preflight failed",
        error instanceof Error ? error.message : error,
      );
      return errorPath("unknown");
    }
  }
  let app: ConvertedAppManifest;
  try {
    app = await deps.convert(code);
  } catch (error) {
    if (error instanceof GitHubRateLimitError) {
      return errorPath("rate_limited");
    }
    console.warn(
      "[github-app] manifest conversion failed",
      error instanceof Error ? error.message : error,
    );
    return errorPath("conversion");
  }
  try {
    await saveWithRetry(deps.save, app);
  } catch (error) {
    console.error(
      "[github-app] could not store the GitHub App",
      error instanceof Error ? error.message : error,
    );
    return errorPath("unknown");
  }
  return `${GITHUB_APP_ADMIN_PATH}?created=1` as Route;
};
