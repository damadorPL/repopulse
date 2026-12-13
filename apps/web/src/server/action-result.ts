import { cache } from "react";
import type { z } from "zod";

import { decryptToken, prisma } from "@repopulse/db";
import type { User as DbUser } from "@repopulse/db";
import {
  GitHubRateLimitError,
  GitHubRepositoryNotFoundError,
  InvalidRepositoryInputError,
} from "@repopulse/github";

import { ForbiddenError, UnauthorizedError } from "@/lib/auth";

/**
 * Shared result plumbing for Server Actions. Thrown errors are redacted in production,
 * so actions return a serializable `ActionResult` instead.
 */

export type ActionErrorCode =
  | "UNAUTHORIZED"
  /** Signed in, but not allowed (super-admin-only actions). */
  | "FORBIDDEN"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  /** A notification channel refused or did not answer ("Send Test"). */
  | "DELIVERY_FAILED"
  | "INTERNAL";

export type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ActionErrorCode; message: string } };

export const ok = <T>(data: T): ActionResult<T> => ({ ok: true, data });

export const fail = (code: ActionErrorCode, message: string): ActionResult<never> => ({
  ok: false,
  error: { code, message },
});

export const invalidInput = (error: z.ZodError): ActionResult<never> =>
  fail("INVALID_INPUT", error.issues[0]?.message ?? "Invalid input");

/** Prisma unique-constraint violation (duck-typed so it doesn't depend on error class identity). */
export const isUniqueConstraintError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "P2002";

/** Prisma foreign-key constraint violation (`P2003`, e.g. a referenced parent row was deleted concurrently). */
export const isForeignKeyConstraintError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "P2003";

/** Maps known errors to results; logs and hides everything else. */
export const toActionError = (error: unknown, action: string): ActionResult<never> => {
  if (error instanceof UnauthorizedError) {
    return fail("UNAUTHORIZED", error.message);
  }
  if (error instanceof ForbiddenError) {
    return fail("FORBIDDEN", error.message);
  }
  if (error instanceof InvalidRepositoryInputError) {
    return fail("INVALID_INPUT", error.message);
  }
  if (error instanceof GitHubRepositoryNotFoundError) {
    return fail("NOT_FOUND", error.message);
  }
  if (error instanceof GitHubRateLimitError) {
    return fail("RATE_LIMITED", error.message);
  }
  console.error(`[${action}] unexpected error`, error);
  return fail("INTERNAL", "Something went wrong. Please try again.");
};

/** Returns the user's GitHub token, or undefined (unauthenticated, 60 req/h) if it can't be decrypted. */
export const getGitHubToken = (
  user: Pick<DbUser, "id" | "githubAccessTokenEncrypted">,
  action: string,
): string | undefined => {
  if (user.githubAccessTokenEncrypted === null || user.githubAccessTokenEncrypted === "") {
    return undefined;
  }
  try {
    return decryptToken(user.githubAccessTokenEncrypted);
  } catch (error) {
    // e.g. TOKEN_ENCRYPTION_KEY rotated — the next sign-in re-encrypts with the new key.
    console.warn(`[${action}] could not decrypt GitHub token for user ${user.id}`, error);
    return undefined;
  }
};

const fetchUserEncryptedToken = cache(async (userId: string): Promise<string | null> => {
  const userModel = (prisma as { user?: { findUnique?: typeof prisma.user.findUnique } }).user;
  const row = await userModel?.findUnique?.({
    where: { id: userId },
    select: { githubAccessTokenEncrypted: true },
  });
  return row?.githubAccessTokenEncrypted ?? null;
});

/**
 * Lazily loads and decrypts the user's GitHub OAuth token when an action or page actually talks to GitHub,
 * avoiding a `User` DB lookup on normal dashboard requests.
 */
export const loadGitHubToken = async (
  user: Pick<DbUser, "id" | "githubAccessTokenEncrypted">,
  action: string,
): Promise<string | undefined> => {
  if (user.githubAccessTokenEncrypted !== null && user.githubAccessTokenEncrypted !== "") {
    return getGitHubToken(user, action);
  }
  const encrypted = await fetchUserEncryptedToken(user.id);
  if (encrypted === null || encrypted === "") {
    return undefined;
  }
  return getGitHubToken({ id: user.id, githubAccessTokenEncrypted: encrypted }, action);
};
