import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_PENDING_INVITES } from "@/lib/invites";
import { hashInviteToken } from "@/server/invite-tokens";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const UnauthorizedError = makeErrorClass("UnauthorizedError");
const ForbiddenError = makeErrorClass("ForbiddenError");

const currentUser = { id: "admin1", isSuperAdmin: true };

const prisma = {
  instanceSettings: { upsert: vi.fn() },
  invite: { count: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(async (fn: (tx: typeof prisma) => unknown) => await fn(prisma)),
};

vi.mock("@/lib/auth", () => ({
  UnauthorizedError,
  ForbiddenError,
  getCurrentUserOrThrow: vi.fn(async () => currentUser),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@repopulse/db", () => ({ prisma, INSTANCE_SETTINGS_ID: 1 }));
vi.mock("@repopulse/github", () => ({
  GitHubRateLimitError: makeErrorClass("GitHubRateLimitError"),
  GitHubRepositoryNotFoundError: makeErrorClass("GitHubRepositoryNotFoundError"),
  InvalidRepositoryInputError: makeErrorClass("InvalidRepositoryInputError"),
}));

const { getCurrentUserOrThrow } = await import("@/lib/auth");
const { createInviteAction, deleteInviteAction, setPublicRegistrationAction } =
  await import("./access");

describe("access actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.isSuperAdmin = true;
    vi.mocked(getCurrentUserOrThrow).mockResolvedValue(currentUser as never);
    prisma.$queryRaw.mockResolvedValue([]);
  });

  describe("super admin guard across access actions", () => {
    it("returns FORBIDDEN for regular users", async () => {
      currentUser.isSuperAdmin = false;
      await expect(setPublicRegistrationAction({ enabled: false })).resolves.toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
      await expect(createInviteAction({ expiresInDays: 7 })).resolves.toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
      await expect(deleteInviteAction({ inviteId: "inv1" })).resolves.toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
    });

    it("returns UNAUTHORIZED when signed out", async () => {
      vi.mocked(getCurrentUserOrThrow).mockRejectedValue(new UnauthorizedError("Not signed in"));
      await expect(setPublicRegistrationAction({ enabled: true })).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAUTHORIZED" },
      });
      await expect(createInviteAction({ expiresInDays: 7 })).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAUTHORIZED" },
      });
      await expect(deleteInviteAction({ inviteId: "inv1" })).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAUTHORIZED" },
      });
    });
  });

  describe("setPublicRegistrationAction", () => {
    it("upserts publicRegistration setting", async () => {
      prisma.instanceSettings.upsert.mockResolvedValueOnce({ publicRegistration: false });
      const result = await setPublicRegistrationAction({ enabled: false });
      expect(result).toStrictEqual({ ok: true, data: { enabled: false } });
      expect(prisma.instanceSettings.upsert).toHaveBeenCalledWith({
        where: { id: 1 },
        create: { id: 1, publicRegistration: false },
        update: { publicRegistration: false },
        select: { publicRegistration: true },
      });
    });
  });

  describe("createInviteAction", () => {
    it("acquires the advisory lock inside $transaction and returns CONFLICT when MAX_PENDING_INVITES is reached", async () => {
      prisma.invite.count.mockResolvedValueOnce(MAX_PENDING_INVITES);
      const result = await createInviteAction({ expiresInDays: 7 });
      expect(result).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      expect(prisma.$transaction).toHaveBeenCalledOnce();
      expect(prisma.$queryRaw).toHaveBeenCalledOnce();
      const [lockCall] = prisma.$queryRaw.mock.calls;
      const sql = ((lockCall?.[0] as string[] | undefined) ?? []).join("");
      expect(sql).toContain("pg_advisory_xact_lock(724512, 3)");
      expect(prisma.invite.create).not.toHaveBeenCalled();
    });

    it("stores hashInviteToken(token) and returns the raw token and InviteView", async () => {
      prisma.invite.count.mockResolvedValueOnce(0);
      prisma.invite.create.mockImplementationOnce(async ({ data }) => ({
        id: "inv1",
        note: data.note,
        expiresAt: data.expiresAt,
        usedAt: null,
        createdAt: new Date("2026-11-01T00:00:00Z"),
        createdBy: { name: "Admin", email: "admin@example.com" },
        usedBy: null,
      }));

      const result = await createInviteAction({ note: "  For Alice  ", expiresInDays: 7 });
      expect(result.ok).toBeTruthy();
      if (!result.ok) {
        return;
      }

      const { token, invite } = result.data;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(invite).toMatchObject({
        id: "inv1",
        note: "For Alice",
        status: "pending",
        createdBy: "Admin",
      });
      expect(prisma.invite.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tokenHash: hashInviteToken(token),
            note: "For Alice",
            createdById: "admin1",
          }),
        }),
      );
    });
  });

  describe("deleteInviteAction", () => {
    it("returns NOT_FOUND when count is 0 and ok(null) when deleted", async () => {
      prisma.invite.deleteMany.mockResolvedValueOnce({ count: 0 });
      await expect(deleteInviteAction({ inviteId: "inv-missing" })).resolves.toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });

      prisma.invite.deleteMany.mockResolvedValueOnce({ count: 1 });
      await expect(deleteInviteAction({ inviteId: "inv1" })).resolves.toStrictEqual({
        ok: true,
        data: null,
      });
    });
  });
});
