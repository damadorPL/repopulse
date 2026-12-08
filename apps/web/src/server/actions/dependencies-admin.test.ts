import { beforeEach, describe, expect, it, vi } from "vitest";

const makeErrorClass = (name: string) =>
  class extends Error {
    override name = name;
  };

const UnauthorizedError = makeErrorClass("UnauthorizedError");
const ForbiddenError = makeErrorClass("ForbiddenError");

const currentUser = { id: "u1", isSuperAdmin: true };
const prisma = { instanceSettings: { upsert: vi.fn() } };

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

const { readDepsEnabledCached } = await import("@/server/deps-enabled-cache");
const { setDepsDefaultScanIntervalAction, setDepsEnabledAction } =
  await import("./dependencies-admin");

describe("setDepsEnabledAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.isSuperAdmin = true;
  });

  it("turns the module on and off and invalidates the depsEnabled cache", async () => {
    await expect(readDepsEnabledCached(async () => false)).resolves.toBeFalsy();
    await expect(setDepsEnabledAction({ enabled: true })).resolves.toStrictEqual({
      ok: true,
      data: { enabled: true },
    });
    await expect(readDepsEnabledCached(async () => true)).resolves.toBeTruthy();
    expect(prisma.instanceSettings.upsert).toHaveBeenCalledWith({
      where: { id: 1 },
      create: { id: 1, depsEnabled: true },
      update: { depsEnabled: true },
    });
    await expect(setDepsEnabledAction({ enabled: false })).resolves.toStrictEqual({
      ok: true,
      data: { enabled: false },
    });
  });

  it("is super admin only", async () => {
    currentUser.isSuperAdmin = false;
    await expect(setDepsEnabledAction({ enabled: true })).resolves.toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();
  });

  it("validates the input", async () => {
    await expect(setDepsEnabledAction({ enabled: "yes" } as never)).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    await expect(setDepsEnabledAction({ enabled: true, extra: 1 } as never)).resolves.toMatchObject(
      {
        ok: false,
        error: { code: "INVALID_INPUT" },
      },
    );
    expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();
  });
});

describe("setDepsDefaultScanIntervalAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.isSuperAdmin = true;
  });

  it("saves a valid default scan interval", async () => {
    await expect(
      setDepsDefaultScanIntervalAction({ scanIntervalHours: 12 }),
    ).resolves.toStrictEqual({
      ok: true,
      data: { scanIntervalHours: 12 },
    });
    expect(prisma.instanceSettings.upsert).toHaveBeenCalledWith({
      where: { id: 1 },
      create: { id: 1, depsDefaultScanIntervalHours: 12 },
      update: { depsDefaultScanIntervalHours: 12 },
    });
  });

  it("is super admin only", async () => {
    currentUser.isSuperAdmin = false;
    await expect(setDepsDefaultScanIntervalAction({ scanIntervalHours: 6 })).resolves.toMatchObject(
      {
        ok: false,
        error: { code: "FORBIDDEN" },
      },
    );
    expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();
  });

  it("rejects unsupported scan intervals", async () => {
    await expect(setDepsDefaultScanIntervalAction({ scanIntervalHours: 8 })).resolves.toMatchObject(
      {
        ok: false,
        error: { code: "INVALID_INPUT" },
      },
    );
    await expect(
      setDepsDefaultScanIntervalAction({ scanIntervalHours: 6, extra: 1 } as never),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(prisma.instanceSettings.upsert).not.toHaveBeenCalled();
  });
});
