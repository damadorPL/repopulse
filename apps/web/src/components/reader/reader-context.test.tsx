import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ActionResult } from "@/server/action-result";
import { getReleaseDrawerAction } from "@/server/actions/feed";

import {
  clearDrawerEntryCache,
  evictFailedDrawerEntry,
  getOrFetchDrawerEntry,
} from "./drawer-cache";
import type { DrawerEntry } from "./drawer-cache";

vi.mock("@/server/actions/feed", () => ({
  getReleaseDrawerAction: vi.fn(),
}));

vi.mock("@/server/actions/release-state", () => ({
  toggleReleaseReadAction: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
  },
}));

const makeDrawerResult = (releaseId: string): ActionResult<DrawerEntry> => ({
  ok: true,
  data: {
    detail: {
      id: releaseId,
      source: "RELEASE",
      tagName: "v1.0.0",
      title: "Release 1.0.0",
      htmlUrl: "https://github.com/acme/web/releases/tag/v1.0.0",
      isPrerelease: false,
      semverType: "MAJOR",
      publishedAt: new Date("2026-01-01T00:00:00Z"),
      repository: {
        id: "repo_1",
        owner: "acme",
        name: "web",
        fullName: "acme/web",
        avatarUrl: null,
        htmlUrl: "https://github.com/acme/web",
      },
      subscriptionId: "sub_1",
      tags: [],
      isRead: false,
      newerThanMine: false,
      isMyVersion: false,
    },
    content: null,
  },
});

describe(getOrFetchDrawerEntry, () => {
  beforeEach(() => {
    clearDrawerEntryCache();
    vi.clearAllMocks();
  });

  it("returns the exact same Promise reference for repeated calls and fetches once", async () => {
    const expected = makeDrawerResult("rel_1");
    vi.mocked(getReleaseDrawerAction).mockResolvedValueOnce(expected);

    const p1 = getOrFetchDrawerEntry("rel_1");
    const p2 = getOrFetchDrawerEntry("rel_1");

    expect(p1).toBe(p2);
    expect(getReleaseDrawerAction).toHaveBeenCalledTimes(1);
    expect(getReleaseDrawerAction).toHaveBeenCalledWith({ releaseId: "rel_1" });
    await expect(p1).resolves.toBe(expected);
    await expect(p2).resolves.toBe(expected);
  });

  it("creates a new Promise and fetches again after clearing the drawer cache", async () => {
    const first = makeDrawerResult("rel_1");
    const second = makeDrawerResult("rel_1");
    vi.mocked(getReleaseDrawerAction).mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const p1 = getOrFetchDrawerEntry("rel_1");
    await expect(p1).resolves.toBe(first);

    clearDrawerEntryCache();

    const p2 = getOrFetchDrawerEntry("rel_1");
    expect(p2).not.toBe(p1);
    expect(getReleaseDrawerAction).toHaveBeenCalledTimes(2);
    await expect(p2).resolves.toBe(second);
  });

  it("keeps settled transient errors cached until evicted by releaseId or on close", async () => {
    const transientError: ActionResult<DrawerEntry> = {
      ok: false,
      error: { code: "INTERNAL", message: "Temporary failure" },
    };
    const recovered = makeDrawerResult("rel_err");
    vi.mocked(getReleaseDrawerAction)
      .mockResolvedValueOnce(transientError)
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce(recovered);

    const p1 = getOrFetchDrawerEntry("rel_err");
    await expect(p1).resolves.toStrictEqual(transientError);
    // Repeated reads while open reuse the settled promise (prevents Suspense re-fetch loops).
    expect(getOrFetchDrawerEntry("rel_err")).toBe(p1);
    expect(getReleaseDrawerAction).toHaveBeenCalledTimes(1);

    evictFailedDrawerEntry("rel_err");
    const p2 = getOrFetchDrawerEntry("rel_err");
    expect(p2).not.toBe(p1);
    await expect(p2).resolves.toStrictEqual({
      ok: false,
      error: { code: "INTERNAL", message: "Could not load release notes." },
    });
    expect(getOrFetchDrawerEntry("rel_err")).toBe(p2);

    evictFailedDrawerEntry();
    const p3 = getOrFetchDrawerEntry("rel_err");
    expect(p3).not.toBe(p2);
    await expect(p3).resolves.toBe(recovered);
    expect(getReleaseDrawerAction).toHaveBeenCalledTimes(3);
  });

  it("does not evict NOT_FOUND or successful drawer entries via evictFailedDrawerEntry", async () => {
    const notFound: ActionResult<DrawerEntry> = {
      ok: false,
      error: { code: "NOT_FOUND", message: "Release not found" },
    };
    const okEntry = makeDrawerResult("rel_ok");
    vi.mocked(getReleaseDrawerAction)
      .mockResolvedValueOnce(notFound)
      .mockResolvedValueOnce(okEntry);

    const pMissing = getOrFetchDrawerEntry("rel_missing");
    const pOk = getOrFetchDrawerEntry("rel_ok");
    await expect(pMissing).resolves.toStrictEqual(notFound);
    await expect(pOk).resolves.toBe(okEntry);

    evictFailedDrawerEntry("rel_missing");
    evictFailedDrawerEntry("rel_ok");
    evictFailedDrawerEntry();

    expect(getOrFetchDrawerEntry("rel_missing")).toBe(pMissing);
    expect(getOrFetchDrawerEntry("rel_ok")).toBe(pOk);
    expect(getReleaseDrawerAction).toHaveBeenCalledTimes(2);
  });
});
