import { describe, expect, it } from "vitest";

import {
  isEventAllowedForScope,
  normalizeEvents,
  validateEventsForScope,
} from "./notification-events";

describe("tag scope", () => {
  it("allows only releases for tag-scoped rules", () => {
    expect(isEventAllowedForScope("RELEASES", true)).toBeTruthy();
    expect(isEventAllowedForScope("DEPENDENCY_UPDATES", true)).toBeFalsy();
    expect(isEventAllowedForScope("DEPENDENCY_PULL_REQUESTS", false)).toBeTruthy();
  });

  it("validates event lists for tag-scoped rules", () => {
    expect(validateEventsForScope(["RELEASES"], true)).toBeNull();
    expect(validateEventsForScope(["RELEASES", "DEPENDENCY_UPDATES"], true)).toMatch(
      /only notify about releases/u,
    );
    expect(validateEventsForScope(["DEPENDENCY_UPDATES"], false)).toBeNull();
  });

  it("normalizes order", () => {
    expect(normalizeEvents(["DEPENDENCY_UPDATES", "RELEASES"])).toStrictEqual([
      "RELEASES",
      "DEPENDENCY_UPDATES",
    ]);
  });
});
