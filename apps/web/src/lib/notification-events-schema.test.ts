import { describe, expect, it } from "vitest";

import { notificationEventsSchema } from "./notification-events-schema";

describe("notificationEventsSchema validation", () => {
  it("needs at least one known event and returns them de-duplicated in a fixed order", () => {
    expect(notificationEventsSchema.safeParse([]).success).toBeFalsy();
    expect(notificationEventsSchema.safeParse(["NOPE"]).success).toBeFalsy();
    expect(notificationEventsSchema.safeParse("RELEASES").success).toBeFalsy();
    expect(notificationEventsSchema.parse(["DEPENDENCY_PULL_REQUESTS", "RELEASES"])).toStrictEqual([
      "RELEASES",
      "DEPENDENCY_PULL_REQUESTS",
    ]);
    expect(notificationEventsSchema.parse(["RELEASES", "RELEASES"])).toStrictEqual(["RELEASES"]);
  });
});
