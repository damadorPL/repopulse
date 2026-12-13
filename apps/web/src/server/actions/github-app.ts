"use server";

import { randomBytes, randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";

import {
  encryptToken,
  GitHubAppKeyUnreadableError,
  INSTANCE_SETTINGS_ID,
  loadGitHubAppSettings,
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
} from "@/lib/github-app-schema";
import type {
  EnableGitHubAppWebhooksInput,
  GitHubAppManifestInput,
  GitHubAppManualInput,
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
import { getGitHubAppView } from "@/server/queries/github-app";
import type { GitHubAppView } from "@/server/queries/github-app";
import {
  getReadyRedis,
  isRealtimeConfigured,
  RealtimeUnavailableError,
  withRedisTimeout,
} from "@/server/realtime";
import { getSuperAdminOrThrow } from "@/server/session";

const WEBHOOK_CONFIG_LOCK_KEY = "lock:gh-app-webhook-config";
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
      const current = await tx.instanceSettings.findUnique({
        where: { id: INSTANCE_SETTINGS_ID },
        select: { githubAppId: true },
      });
      // A webhook secret belongs to one App: keep the saved one only when the App is the same.
      let secretUpdate: { githubAppWebhookSecretEncrypted?: string | null } = {};
      if (encryptedWebhookSecret !== null) {
        secretUpdate = { githubAppWebhookSecretEncrypted: encryptedWebhookSecret };
      } else if (current?.githubAppId !== app.id) {
        secretUpdate = { githubAppWebhookSecretEncrypted: null };
      }
      const data = {
        githubAppId: app.id,
        githubAppSlug: app.slug,
        githubAppClientId: app.clientId,
        githubAppOwner: app.owner,
        githubAppPrivateKeyEncrypted: encryptedPrivateKey,
        ...secretUpdate,
      };
      await tx.instanceSettings.upsert({
        where: { id: INSTANCE_SETTINGS_ID },
        create: { id: INSTANCE_SETTINGS_ID, ...data },
        update: data,
      });
    });
    revalidateGitHubApp();
    return ok(await getGitHubAppView(admin.githubLogin));
  } catch (error) {
    return toActionError(error, "saveGitHubAppSettingsAction");
  }
};

/**
 * Forgets the App (id, slug, key, secret). The App itself stays on GitHub: delete it there too. Dependency
 * projects keep working in notify mode; PR modes need an App again.
 */
export const removeGitHubAppSettingsAction = async (): Promise<ActionResult<GitHubAppView>> => {
  try {
    const admin = await getSuperAdminOrThrow();
    const data = {
      githubAppId: null,
      githubAppSlug: null,
      githubAppClientId: null,
      githubAppOwner: null,
      githubAppPrivateKeyEncrypted: null,
      githubAppWebhookSecretEncrypted: null,
    };
    await prisma.instanceSettings.upsert({
      where: { id: INSTANCE_SETTINGS_ID },
      create: { id: INSTANCE_SETTINGS_ID, ...data },
      update: data,
    });
    revalidateGitHubApp();
    return ok(await getGitHubAppView(admin.githubLogin));
  } catch (error) {
    return toActionError(error, "removeGitHubAppSettingsAction");
  }
};

export interface EnableGitHubAppWebhooksResult {
  /** Where GitHub now delivers the App's webhooks. */
  webhookUrl: string;
  /** A new secret was generated (none was saved, or `rotateSecret`). */
  secretCreated: boolean;
}

/**
 * Points the App's webhook at `<APP_BASE_URL>/api/github-app/webhook` (`PATCH /app/hook/config`,
 * App JWT) with a secret RepoPulse knows: the saved one, or a new random one (32 bytes, hex) stored
 * encrypted once GitHub accepted it. Only offered for a public `https://` APP_BASE_URL.
 *
 * GitHub's API can't activate the hook or subscribe to events: the super admin then ticks "Active"
 * and the Push + Pull request events in the App's settings (the page shows these steps).
 */
export const enableGitHubAppWebhooksAction = async (
  input: EnableGitHubAppWebhooksInput = {},
): Promise<ActionResult<EnableGitHubAppWebhooksResult>> => {
  try {
    await getSuperAdminOrThrow();
    const parsed = enableGitHubAppWebhooksInput.safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error);
    }

    const target = githubAppWebhookTarget(resolveAppBaseUrl());
    if (target.url === null) {
      return fail("UNAVAILABLE", target.reason);
    }

    let lockRedis: Awaited<ReturnType<typeof getReadyRedis>> | null = null;
    let lockToken: string | null = null;
    if (isRealtimeConfigured()) {
      try {
        const redis = await getReadyRedis();
        const candidateToken = randomUUID();
        const acquired = await withRedisTimeout(
          redis.set(
            WEBHOOK_CONFIG_LOCK_KEY,
            candidateToken,
            "PX",
            WEBHOOK_CONFIG_LOCK_TTL_MS,
            "NX",
          ),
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
      let app: Awaited<ReturnType<typeof loadGitHubAppSettings>>;
      try {
        app = await loadGitHubAppSettings(prisma);
      } catch (error) {
        if (error instanceof GitHubAppKeyUnreadableError) {
          return fail("UNAVAILABLE", error.message);
        }
        throw error;
      }
      if (!app) {
        return fail("NOT_FOUND", "Set up the GitHub App first.");
      }

      const existingSecret =
        app.webhookSecret !== null && app.webhookSecret !== "" ? app.webhookSecret : null;
      const secretCreated = parsed.data.rotateSecret || existingSecret === null;
      const secret =
        parsed.data.rotateSecret || existingSecret === null
          ? randomBytes(32).toString("hex")
          : existingSecret;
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
        const { count } = await prisma.instanceSettings.updateMany({
          where: { id: INSTANCE_SETTINGS_ID, githubAppId: app.appId },
          data: { githubAppWebhookSecretEncrypted: encryptedSecret },
        });
        if (count === 0) {
          return fail(
            "CONFLICT",
            "The GitHub App configuration changed while updating webhooks. Reload and try again.",
          );
        }
      }
      revalidatePath(GITHUB_APP_ADMIN_PATH);
      return ok({ webhookUrl: target.url, secretCreated });
    } finally {
      if (lockRedis && lockToken !== null) {
        try {
          if (typeof lockRedis.eval === "function") {
            await withRedisTimeout(
              lockRedis.eval(RELEASE_LOCK_LUA, 1, WEBHOOK_CONFIG_LOCK_KEY, lockToken),
            );
          } else {
            const currentValue = await withRedisTimeout(lockRedis.get(WEBHOOK_CONFIG_LOCK_KEY));
            if (currentValue === lockToken) {
              await withRedisTimeout(lockRedis.del(WEBHOOK_CONFIG_LOCK_KEY));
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
