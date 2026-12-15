"use server";

import { randomBytes, randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";

import {
  encryptToken,
  GitHubAppKeyUnreadableError,
  loadGitHubAppByAppId,
  prisma,
} from "@repopulse/db";
import {
  appManifestFormUrl,
  buildAppManifest,
  getAuthenticatedApp,
  GitHubAppAuthError,
  updateAppWebhookConfig,
} from "@repopulse/github";
import { resolveAppBaseUrl } from "@repopulse/notifications";

import { githubAppWebhookTarget } from "@/lib/github-app";
import {
  enableGitHubAppWebhooksInput,
  githubAppManifestInput,
  githubAppManualInput,
  removeGitHubAppInput,
} from "@/lib/github-app-schema";
import type {
  EnableGitHubAppWebhooksInput,
  GitHubAppManifestInput,
  GitHubAppManualInput,
  RemoveGitHubAppInput,
} from "@/lib/github-app-schema";
import { fail, invalidInput, ok, toActionError } from "@/server/action-result";
import type { ActionResult } from "@/server/action-result";
import {
  createManifestState,
  GITHUB_APP_ADMIN_PATH,
  GITHUB_APP_MANIFEST_STATE_IDENTIFIER,
  GITHUB_APP_STATE_COOKIE,
  GITHUB_APP_STATE_MAX_AGE_MS,
  githubAppStateCookieOptions,
  hashManifestState,
} from "@/server/github-app";
import { getGitHubAppViewByAppId } from "@/server/queries/github-app";
import type { GitHubAppView } from "@/server/queries/github-app";
import {
  getReadyRedis,
  isRealtimeConfigured,
  RealtimeUnavailableError,
  withRedisTimeout,
} from "@/server/realtime";
import { getSuperAdminOrThrow } from "@/server/session";

const WEBHOOK_CONFIG_LOCK_KEY_PREFIX = "lock:gh-app-webhook-config:";
const WEBHOOK_CONFIG_LOCK_TTL_MS = 30_000;
const RELEASE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

const revalidateGitHubApp = (): void => {
  revalidatePath(GITHUB_APP_ADMIN_PATH);
  revalidatePath("/admin");
  revalidatePath("/admin/dependencies");
  revalidatePath("/dependencies", "layout");
};

/**
 * Step 1 of the manifest flow: sets the `state` cookie (httpOnly, sameSite=lax, 10 minutes) and returns
 * where the browser posts the manifest. The client then submits a plain form (`manifest=<json>`) to
 * `formUrl`; GitHub sends the browser back to `/api/github-app/manifest/callback?code=…&state=…`.
 */
export const startGitHubAppManifestAction = async (
  input: GitHubAppManifestInput,
): Promise<ActionResult<{ formUrl: string; manifest: string }>> => {
  try {
    await getSuperAdminOrThrow();
    const parsed = githubAppManifestInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { organization, name } = parsed.data;

    let manifest: Record<string, unknown>;
    try {
      manifest = buildAppManifest({ appBaseUrl: resolveAppBaseUrl(), ...(name ? { name } : {}) });
    } catch {
      return fail(
        "UNAVAILABLE",
        "APP_BASE_URL is not a valid http(s) URL. Fix it in the server environment first.",
      );
    }
    const state = createManifestState();
    const formUrl = appManifestFormUrl(state, organization || undefined);
    await prisma.verification.create({
      data: {
        identifier: GITHUB_APP_MANIFEST_STATE_IDENTIFIER,
        value: hashManifestState(state),
        expiresAt: new Date(Date.now() + GITHUB_APP_STATE_MAX_AGE_MS),
      },
    });
    const cookieStore = await cookies();
    cookieStore.set(GITHUB_APP_STATE_COOKIE, state, githubAppStateCookieOptions());
    return ok({ formUrl, manifest: JSON.stringify(manifest) });
  } catch (error) {
    return toActionError(error, "startGitHubAppManifestAction");
  }
};

/**
 * Manual setup (an existing App, or when the manifest flow isn't possible): App id, slug and private key.
 * The pair is validated by signing a JWT and calling `GET /app`; the slug must be the one GitHub returns.
 * Returns the view model, which never contains the key or the webhook secret.
 */
export const saveGitHubAppSettingsAction = async (
  input: GitHubAppManualInput,
): Promise<ActionResult<GitHubAppView>> => {
  try {
    const admin = await getSuperAdminOrThrow();
    const parsed = githubAppManualInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { appId, slug, privateKey, webhookSecret } = parsed.data;

    let app: Awaited<ReturnType<typeof getAuthenticatedApp>>;
    try {
      app = await getAuthenticatedApp({ appId, privateKey });
    } catch (error) {
      if (error instanceof GitHubAppAuthError) {
        return fail("INVALID_INPUT", error.message);
      }
      throw error;
    }
    if (app.id !== appId) {
      return fail(
        "INVALID_INPUT",
        "GitHub returned a different App for this key. Check the App ID.",
      );
    }
    if (app.slug.toLowerCase() !== slug) {
      return fail(
        "INVALID_INPUT",
        `This key belongs to the App “${app.slug}”, not “${slug}”. Check the slug.`,
      );
    }

    const encryptedPrivateKey = encryptToken(privateKey);
    const encryptedWebhookSecret = webhookSecret ? encryptToken(webhookSecret) : null;

    await prisma.$transaction(async (tx) => {
      const current = await tx.gitHubApp.findUnique({
        where: { appId: app.id },
        select: { id: true },
      });
      const data = {
        appId: app.id,
        slug: app.slug,
        clientId: app.clientId,
        owner: app.owner,
        privateKeyEncrypted: encryptedPrivateKey,
        ...(encryptedWebhookSecret !== null
          ? { webhookSecretEncrypted: encryptedWebhookSecret }
          : current === null
            ? { webhookSecretEncrypted: null }
            : {}),
      };
      await tx.gitHubApp.upsert({
        where: { appId: app.id },
        create: data,
        update: data,
      });
    });
    revalidateGitHubApp();
    const saved = await getGitHubAppViewByAppId(app.id, admin.githubLogin);
    if (!saved) {
      return fail("UNAVAILABLE", "The GitHub App could not be loaded after saving.");
    }
    return ok(saved);
  } catch (error) {
    return toActionError(error, "saveGitHubAppSettingsAction");
  }
};

/**
 * Forgets one configured App (by `appId`). The App itself stays on GitHub: delete it there too.
 * Dependency projects that pinned this App have `githubAppId` set to `null` (auto-detect) and keep
 * working in notify mode; PR modes need an installed App again.
 */
export const removeGitHubAppSettingsAction = async (
  input: RemoveGitHubAppInput,
): Promise<ActionResult<{ appId: number }>> => {
  try {
    await getSuperAdminOrThrow();
    const parsed = removeGitHubAppInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { appId } = parsed.data;
    const deleted = await prisma.gitHubApp.deleteMany({ where: { appId } });
    if (deleted.count === 0) {
      return fail("NOT_FOUND", "GitHub App not found.");
    }
    revalidateGitHubApp();
    return ok({ appId });
  } catch (error) {
    return toActionError(error, "removeGitHubAppSettingsAction");
  }
};

export interface EnableGitHubAppWebhooksResult {
  appId: number;
  /** Where GitHub now delivers the App's webhooks. */
  webhookUrl: string;
  /** A new secret was generated (none was saved, or `rotateSecret`). */
  secretCreated: boolean;
}

/**
 * Points one App's webhook at `<APP_BASE_URL>/api/github-app/webhook` (`PATCH /app/hook/config`,
 * App JWT) with a secret RepoPulse knows: the saved one, or a new random one (32 bytes, hex) stored
 * encrypted once GitHub accepted it. Only offered for a public `https://` APP_BASE_URL.
 *
 * GitHub's API can't activate the hook or subscribe to events: the super admin then ticks "Active"
 * and the Push + Pull request events in the App's settings (the page shows these steps).
 */
export const enableGitHubAppWebhooksAction = async (
  input: EnableGitHubAppWebhooksInput,
): Promise<ActionResult<EnableGitHubAppWebhooksResult>> => {
  try {
    await getSuperAdminOrThrow();
    const parsed = enableGitHubAppWebhooksInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }
    const { appId, rotateSecret } = parsed.data;

    const target = githubAppWebhookTarget(resolveAppBaseUrl());
    if (target.url === null) {
      return fail("UNAVAILABLE", target.reason);
    }

    const lockKey = `${WEBHOOK_CONFIG_LOCK_KEY_PREFIX}${appId}`;
    let lockRedis: Awaited<ReturnType<typeof getReadyRedis>> | null = null;
    let lockToken: string | null = null;
    if (isRealtimeConfigured()) {
      try {
        const redis = await getReadyRedis();
        const candidateToken = randomUUID();
        const acquired = await withRedisTimeout(
          redis.set(lockKey, candidateToken, "PX", WEBHOOK_CONFIG_LOCK_TTL_MS, "NX"),
        );
        if (acquired !== "OK") {
          return fail(
            "CONFLICT",
            "Webhook configuration is already being updated. Try again in a moment.",
          );
        }
        lockRedis = redis;
        lockToken = candidateToken;
      } catch (error) {
        if (!(error instanceof RealtimeUnavailableError)) {
          throw error;
        }
      }
    }

    try {
      let app: Awaited<ReturnType<typeof loadGitHubAppByAppId>>;
      try {
        app = await loadGitHubAppByAppId(prisma, appId);
      } catch (error) {
        if (error instanceof GitHubAppKeyUnreadableError) {
          return fail("UNAVAILABLE", error.message);
        }
        throw error;
      }
      if (!app) {
        return fail("NOT_FOUND", "GitHub App not found.");
      }

      const existingSecret =
        app.webhookSecret !== null && app.webhookSecret !== "" ? app.webhookSecret : null;
      const secretCreated = rotateSecret || existingSecret === null;
      const secret =
        rotateSecret || existingSecret === null ? randomBytes(32).toString("hex") : existingSecret;
      const encryptedSecret = encryptToken(secret);
      try {
        await updateAppWebhookConfig(
          { appId: app.appId, privateKey: app.privateKey },
          { url: target.url, secret, contentType: "json" },
        );
      } catch (error) {
        if (error instanceof GitHubAppAuthError) {
          return fail("UNAVAILABLE", error.message);
        }
        throw error;
      }
      // Stored only after GitHub accepted it: a failed call leaves the saved secret (and GitHub's) unchanged.
      if (secretCreated) {
        const { count } = await prisma.gitHubApp.updateMany({
          where: { appId: app.appId },
          data: { webhookSecretEncrypted: encryptedSecret },
        });
        if (count === 0) {
          return fail(
            "CONFLICT",
            "The GitHub App configuration changed while updating webhooks. Reload and try again.",
          );
        }
      }
      revalidatePath(GITHUB_APP_ADMIN_PATH);
      return ok({ appId: app.appId, webhookUrl: target.url, secretCreated });
    } finally {
      if (lockRedis && lockToken !== null) {
        try {
          if (typeof lockRedis.eval === "function") {
            await withRedisTimeout(lockRedis.eval(RELEASE_LOCK_LUA, 1, lockKey, lockToken));
          } else {
            const currentValue = await withRedisTimeout(lockRedis.get(lockKey));
            if (currentValue === lockToken) {
              await withRedisTimeout(lockRedis.del(lockKey));
            }
          }
        } catch {
          // Best-effort unlock; TTL expires automatically.
        }
      }
    }
  } catch (error) {
    return toActionError(error, "enableGitHubAppWebhooksAction");
  }
};
