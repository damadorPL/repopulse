import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ActionResult } from "@/server/action-result";
import { getReleaseDrawerAction } from "@/server/actions/feed";

import { clearDrawerEntryCache, getOrFetchDrawerEntry } from "./drawer-cache";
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
});
