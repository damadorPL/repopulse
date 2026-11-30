import { describe, expect, it } from "vitest";

import { createUrlSearchSyncState, reconcileUrlSearchQuery } from "./url-search";

describe("url-search sync", () => {
  it("ignores in-flight self-pushed updates while the user keeps typing", () => {
    const state = { ...createUrlSearchSyncState(""), pendingPushes: ["a", "ab"] };

    // First navigation resolves while user has already typed further.
    expect(reconcileUrlSearchQuery(state, "a")).toBeFalsy();
    // Second navigation resolves.
    expect(reconcileUrlSearchQuery(state, "ab")).toBeFalsy();
    expect(state.pendingPushes).toStrictEqual([]);
  });

  it("handles skipped intermediate navigations", () => {
    const state = { ...createUrlSearchSyncState(""), pendingPushes: ["a", "ab"] };

    expect(reconcileUrlSearchQuery(state, "ab")).toBeFalsy();
    expect(state.pendingPushes).toStrictEqual([]);
  });

  it("syncs external URL changes such as back button or clear links", () => {
    const state = { ...createUrlSearchSyncState(""), pendingPushes: ["react"] };

    expect(reconcileUrlSearchQuery(state, "react")).toBeFalsy();

    // User clicks "Clear search" link or navigates back.
    expect(reconcileUrlSearchQuery(state, "")).toBeTruthy();
    expect(state.lastUrlQuery).toBe("");
    expect(state.pendingPushes).toStrictEqual([]);
  });

  it("syncs when navigating back to a previously visited query after it was consumed", () => {
    const state = { ...createUrlSearchSyncState(""), pendingPushes: ["a", "ab"] };

    expect(reconcileUrlSearchQuery(state, "a")).toBeFalsy();
    expect(reconcileUrlSearchQuery(state, "ab")).toBeFalsy();

    // Browser back returns to "a", which is no longer pending.
    expect(reconcileUrlSearchQuery(state, "a")).toBeTruthy();
  });
});
