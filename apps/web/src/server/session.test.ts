import { beforeEach, describe, expect, it, vi } from "vitest";

import { getSuperAdminOrThrow, requireSuperAdmin, requireUser } from "./session";

const { ForbiddenError, UnauthorizedError, getCurrentUserOrThrow, notFound, redirect } = vi.hoisted(
  () => {
    const createNamedErrorClass = (errorName: string, defaultMessage?: string) =>
      class extends Error {
        constructor(message = defaultMessage) {
          super(message);
          this.name = errorName;
        }
      };
    return {
      UnauthorizedError: createNamedErrorClass("UnauthorizedError"),
      ForbiddenError: createNamedErrorClass("ForbiddenError", "Administrator access is required."),
      getCurrentUserOrThrow: vi.fn(),
      redirect: vi.fn((url: string) => {
        throw new Error(`NEXT_REDIRECT:${url}`);
      }),
      notFound: vi.fn(() => {
        throw new Error("NEXT_NOT_FOUND");
      }),
    };
  },
);

vi.mock("@/lib/auth", () => ({
  UnauthorizedError,
  ForbiddenError,
  getCurrentUserOrThrow,
}));
vi.mock("next/navigation", () => ({ redirect, notFound }));

describe("session", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe(requireUser, () => {
    it("returns the signed-in user", async () => {
      const user = { id: "u1", isSuperAdmin: false };
      getCurrentUserOrThrow.mockResolvedValueOnce(user);
      await expect(requireUser()).resolves.toBe(user);
    });

    it("redirects to /login on UnauthorizedError and rethrows unexpected errors", async () => {
      getCurrentUserOrThrow.mockRejectedValueOnce(new UnauthorizedError("Not signed in"));
      await expect(requireUser()).rejects.toThrow("NEXT_REDIRECT:/login");
      expect(redirect).toHaveBeenCalledWith("/login");

      getCurrentUserOrThrow.mockRejectedValueOnce(new Error("DB error"));
      await expect(requireUser()).rejects.toThrow("DB error");
    });
  });

  describe(requireSuperAdmin, () => {
    it("returns the user when isSuperAdmin is true and calls notFound() when false", async () => {
      const admin = { id: "admin1", isSuperAdmin: true };
      getCurrentUserOrThrow.mockResolvedValueOnce(admin);
      await expect(requireSuperAdmin()).resolves.toBe(admin);
      expect(getCurrentUserOrThrow).toHaveBeenLastCalledWith(true);

      getCurrentUserOrThrow.mockResolvedValueOnce({ id: "u1", isSuperAdmin: false });
      await expect(requireSuperAdmin()).rejects.toThrow("NEXT_NOT_FOUND");
      expect(getCurrentUserOrThrow).toHaveBeenLastCalledWith(true);
      expect(notFound).toHaveBeenCalledOnce();
    });

    it("redirects to /login on UnauthorizedError and rethrows unexpected errors", async () => {
      getCurrentUserOrThrow.mockRejectedValueOnce(new UnauthorizedError("Not signed in"));
      await expect(requireSuperAdmin()).rejects.toThrow("NEXT_REDIRECT:/login");
      expect(redirect).toHaveBeenCalledWith("/login");

      getCurrentUserOrThrow.mockRejectedValueOnce(new Error("DB error"));
      await expect(requireSuperAdmin()).rejects.toThrow("DB error");
    });
  });

  describe(getSuperAdminOrThrow, () => {
    it("returns the super admin or throws ForbiddenError for regular users", async () => {
      const admin = { id: "admin1", isSuperAdmin: true };
      getCurrentUserOrThrow.mockResolvedValueOnce(admin);
      await expect(getSuperAdminOrThrow()).resolves.toBe(admin);
      expect(getCurrentUserOrThrow).toHaveBeenLastCalledWith(true);

      getCurrentUserOrThrow.mockResolvedValueOnce({ id: "u1", isSuperAdmin: false });
      await expect(getSuperAdminOrThrow()).rejects.toBeInstanceOf(ForbiddenError);
      expect(getCurrentUserOrThrow).toHaveBeenLastCalledWith(true);
    });
  });
});
