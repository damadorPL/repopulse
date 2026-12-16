import { notFound, redirect } from "next/navigation";

import type { User as DbUser } from "@repopulse/db";

import { ForbiddenError, getCurrentUserOrThrow, UnauthorizedError } from "@/lib/auth";

/**
 * For Server Components: the signed-in user, or a redirect to /login.
 * Layouts and pages render in parallel, so every page must call this itself rather than
 * relying on the layout's check.
 */
export const requireUser = async (): Promise<DbUser> => {
  try {
    return await getCurrentUserOrThrow();
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      redirect("/login");
    }
    throw error;
  }
};

/** For instance-settings pages: the super admin, a 404 for everyone else, or a redirect to /login. */
export const requireSuperAdmin = async (): Promise<DbUser> => {
  let user: DbUser;
  try {
    user = await getCurrentUserOrThrow(true);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      redirect("/login");
    }
    throw error;
  }
  if (!user.isSuperAdmin) {
    notFound();
  }
  return user;
};

/** For Server Actions: the super admin, or throws {@link ForbiddenError} / `UnauthorizedError`. */
export const getSuperAdminOrThrow = async (): Promise<DbUser> => {
  const user = await getCurrentUserOrThrow(true);
  if (!user.isSuperAdmin) {
    throw new ForbiddenError();
  }
  return user;
};
