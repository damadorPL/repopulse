import { AsyncLocalStorage } from "node:async_hooks";

import { betterAuth, APIError } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { nextCookies } from "better-auth/next-js";
import { cookies, headers } from "next/headers";
import { cache } from "react";

import { encryptToken, prisma } from "@repopulse/db";
import type { Prisma, User as DbUser } from "@repopulse/db";

import { mapGitHubProfileToUser } from "@/lib/github-profile";
import { INVITE_COOKIE } from "@/lib/invites";
import { admitNewGitHubUser } from "@/server/registration";

export { ForbiddenError } from "./forbidden-error";

export class UnauthorizedError extends Error {
  constructor(message = "You must be signed in to do that.") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

const txStorage = new AsyncLocalStorage<Prisma.TransactionClient>();
const pendingClaimedInvites = new WeakMap<object, string>();
const pendingAccountTokenUpdates = new WeakMap<object, string>();

const prismaWithTxTracking = new Proxy(prisma, {
  get(target, prop) {
    if (prop === "$transaction") {
      return async (
        arg: ((tx: Prisma.TransactionClient) => Promise<unknown>) | Prisma.PrismaPromise<unknown>[],
        ...rest: unknown[]
      ) => {
        if (Array.isArray(arg)) {
          return await target.$transaction(
            arg,
            ...(rest as [Parameters<typeof prisma.$transaction>[1]?]),
          );
        }
        return await target.$transaction(
          async (tx) => await txStorage.run(tx, async () => await arg(tx)),
          ...(rest as [Parameters<typeof prisma.$transaction>[1]?]),
        );
      };
    }
    const value: unknown = Reflect.get(target, prop, target);
    if (typeof value === "function") {
      return (value as { bind: (thisArg: object) => unknown }).bind(target);
    }
    return value;
  },
});

const resolveBaseUrl = (): string | undefined =>
  process.env.AUTH_URL ?? process.env.NEXTAUTH_URL ?? process.env.BETTER_AUTH_URL ?? undefined;

const resolveTrustedOrigins = (): string[] => {
  const candidates = [
    process.env.AUTH_URL,
    process.env.NEXTAUTH_URL,
    process.env.BETTER_AUTH_URL,
    process.env.APP_BASE_URL,
  ];
  const origins = new Set<string>();
  for (const raw of candidates) {
    if (raw === undefined || raw.length === 0) {
      continue;
    }
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // Ignore malformed env values; Better Auth will still derive from the request if needed.
    }
  }
  return [...origins];
};

const readInviteCookieSafely = async (): Promise<{
  token: string | undefined;
  cookieStore: Awaited<ReturnType<typeof cookies>> | null;
}> => {
  try {
    const cookieStore = await cookies();
    return { token: cookieStore.get(INVITE_COOKIE)?.value, cookieStore };
  } catch {
    return { token: undefined, cookieStore: null };
  }
};

const resolveSecret = (): string | undefined => {
  const configured = process.env.AUTH_SECRET ?? process.env.BETTER_AUTH_SECRET;
  if (configured !== undefined && configured.length > 0) {
    return configured;
  }
  // Next.js sets NEXT_PHASE=phase-production-build during `next build` (e.g. Docker builds before runtime secrets exist).
  if (process.env.NEXT_PHASE === "phase-production-build") {
    return "repopulse-build-placeholder-secret-not-used-at-runtime";
  }
  return undefined;
};

const createAuth = () => {
  const trustedOrigins = resolveTrustedOrigins();

  return betterAuth({
    secret: resolveSecret(),
    baseURL: resolveBaseUrl(),
    basePath: "/api/auth",
    ...(trustedOrigins.length > 0 ? { trustedOrigins } : {}),
    advanced: {
      trustedProxyHeaders: true,
    },
    onAPIError: {
      errorURL: "/login",
    },
    disabledPaths: [
      "/update-user",
      "/sign-in/social",
      "/sign-up/email",
      "/sign-in/email",
      "/link-social",
      "/unlink-account",
      "/delete-user",
      "/delete-user/callback",
      "/change-email",
      "/change-password",
      "/set-password",
      "/request-password-reset",
      "/request-password-reset/callback",
      "/reset-password",
      "/verify-password",
      "/verify-email",
      "/send-verification-email",
      "/update-session",
      "/refresh-token",
      "/get-access-token",
      "/account-info",
    ],
    database: prismaAdapter(prismaWithTxTracking, {
      provider: "postgresql",
      transaction: true,
    }),
    account: {
      accountLinking: {
        enabled: false,
      },
    },
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 30,
      },
    },
    user: {
      fields: {
        image: "avatarUrl",
      },
      additionalFields: {
        githubId: { type: "string", required: false, input: false },
        githubLogin: { type: "string", required: false, input: false },
        isSuperAdmin: { type: "boolean", required: false, defaultValue: false, input: false },
      },
    },
    socialProviders: {
      github: {
        clientId: process.env.AUTH_GITHUB_ID ?? "",
        clientSecret: process.env.AUTH_GITHUB_SECRET ?? "",
        disableDefaultScope: true,
        scope: ["read:user", "user:email"],
        overrideUserInfoOnSignIn: true,
        mapProfileToUser(profile) {
          return mapGitHubProfileToUser(profile);
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          async before(_user, context) {
            const tx = txStorage.getStore();
            if (!tx) {
              throw new APIError("INTERNAL_SERVER_ERROR", {
                code: "INTERNAL_ERROR",
                message: "Sign-up requires a database transaction.",
              });
            }
            const { token: inviteToken } = await readInviteCookieSafely();
            const decision = await admitNewGitHubUser(inviteToken, tx);
            if (!decision.admitted) {
              throw new APIError("FORBIDDEN", {
                code: decision.errorCode,
                message: decision.errorCode,
              });
            }
            if (
              decision.claimedInviteTokenHash !== null &&
              decision.claimedInviteTokenHash.length > 0 &&
              context
            ) {
              pendingClaimedInvites.set(context, decision.claimedInviteTokenHash);
            }
            if (!decision.isSuperAdmin) {
              return;
            }
            return { data: { isSuperAdmin: true } };
          },
          async after() {
            const { token, cookieStore } = await readInviteCookieSafely();
            if (cookieStore && token !== undefined) {
              // Single-use: clear after commit so rolled-back signups don't lose the invite cookie.
              try {
                cookieStore.delete(INVITE_COOKIE);
              } catch {
                // Cookie writes may be unavailable here; the short-lived cookie expires itself.
              }
            }
          },
        },
      },
      account: {
        create: {
          async before(account, context) {
            const db = txStorage.getStore() ?? prisma;
            if (context) {
              const claimedTokenHash = pendingClaimedInvites.get(context);
              if (claimedTokenHash !== undefined && claimedTokenHash.length > 0) {
                pendingClaimedInvites.delete(context);
                await db.invite.update({
                  where: { tokenHash: claimedTokenHash },
                  data: { usedById: account.userId },
                });
              }
            }
            if (
              account.providerId === "github" &&
              typeof account.accessToken === "string" &&
              account.accessToken.length > 0
            ) {
              const githubAccessTokenEncrypted = encryptToken(account.accessToken);
              await db.user.update({
                where: { id: account.userId },
                data: { githubAccessTokenEncrypted },
              });
            }
            // Never persist plaintext OAuth tokens on Account; RepoPulse stores only the AES-256-GCM encrypted token on User.
            return {
              data: {
                accessToken: null,
                refreshToken: null,
                idToken: null,
              },
            };
          },
        },
        update: {
          // oxlint-disable-next-line eslint/require-await -- Better Auth databaseHooks.account.update.before requires a Promise return.
          async before(account, context) {
            if (
              typeof account.accessToken === "string" &&
              account.accessToken.length > 0 &&
              context
            ) {
              pendingAccountTokenUpdates.set(context, encryptToken(account.accessToken));
            }
            return {
              data: {
                accessToken: null,
                refreshToken: null,
                idToken: null,
              },
            };
          },
          async after(account, context) {
            if (account.providerId === "github" && context) {
              const encrypted = pendingAccountTokenUpdates.get(context);
              if (encrypted !== undefined && encrypted.length > 0) {
                pendingAccountTokenUpdates.delete(context);
                const db = txStorage.getStore() ?? prisma;
                await db.user.update({
                  where: { id: account.userId },
                  data: { githubAccessTokenEncrypted: encrypted },
                });
              }
            }
          },
        },
      },
    },
    plugins: [nextCookies()],
  });
};

type BetterAuthInstance = ReturnType<typeof createAuth>;

declare global {
  var betterAuthInstance: BetterAuthInstance | undefined;
}

const getAuth = (): BetterAuthInstance => {
  globalThis.betterAuthInstance ??= createAuth();
  return globalThis.betterAuthInstance;
};

/**
 * Better Auth instance — GitHub OAuth with database-backed sessions.
 *
 * Lazily initialized on first access so Next.js build-time module evaluation
 * does not fail when runtime secrets (`AUTH_SECRET`) are not present yet.
 *
 * Env: `AUTH_SECRET` / `BETTER_AUTH_SECRET`, `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`,
 * and `AUTH_URL` / `NEXTAUTH_URL` / `BETTER_AUTH_URL`.
 */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Lazy Proxy target for deferred Better Auth initialization
export const auth: BetterAuthInstance = new Proxy({} as BetterAuthInstance, {
  get(_target, prop) {
    if (prop === "then" || prop === "__esModule" || typeof prop === "symbol") {
      return;
    }
    const instance = getAuth();
    const value: unknown = Reflect.get(instance, prop, instance);
    if (typeof value === "function") {
      return (value as { bind: (thisArg: object) => unknown }).bind(instance);
    }
    return value;
  },
  has(_target, prop) {
    if (prop === "then" || prop === "__esModule" || typeof prop === "symbol") {
      return false;
    }
    return prop in getAuth();
  },
});

/**
 * Returns the signed-in user's DB row from the Better Auth session without a second `User` query.
 * Memoized per request so multiple callers in one render/action share one session lookup.
 * Encrypted GitHub OAuth tokens are loaded lazily via `loadGitHubToken()` only when needed.
 */
export const getCurrentUserOrThrow = cache(async (disableCookieCache = false): Promise<DbUser> => {
  const requestHeaders = await headers();
  const session = await auth.api.getSession({
    headers: requestHeaders,
    ...(disableCookieCache ? { query: { disableCookieCache: true } } : {}),
  });
  const sessionUser = session?.user;
  if (sessionUser === undefined || sessionUser.id.length === 0) {
    throw new UnauthorizedError();
  }
  return {
    id: sessionUser.id,
    email: sessionUser.email,
    emailVerified: sessionUser.emailVerified,
    name: sessionUser.name,
    avatarUrl: sessionUser.image ?? null,
    githubId: sessionUser.githubId ?? "",
    githubLogin: sessionUser.githubLogin ?? null,
    isSuperAdmin: Boolean(sessionUser.isSuperAdmin),
    githubAccessTokenEncrypted: null,
    createdAt:
      sessionUser.createdAt instanceof Date
        ? sessionUser.createdAt
        : new Date(sessionUser.createdAt),
    updatedAt:
      sessionUser.updatedAt instanceof Date
        ? sessionUser.updatedAt
        : new Date(sessionUser.updatedAt),
  };
});
