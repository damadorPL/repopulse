import { describe, expect, it } from "vitest";

import { safeCallbackUrl } from "./safe-callback-url";

describe(safeCallbackUrl, () => {
  it("preserves same-origin relative paths with query strings and hashes", () => {
    expect(safeCallbackUrl("/")).toBe("/");
    expect(safeCallbackUrl("/repositories?filter=unread#top")).toBe(
      "/repositories?filter=unread#top",
    );
  });

  it.each([undefined, "", "https://example.com/", "//example.com/", "/\\example.com", "/foo\\bar"])(
    "rejects unsafe callback URL %j",
    (input) => {
      expect(safeCallbackUrl(input)).toBe("/");
    },
  );
});
