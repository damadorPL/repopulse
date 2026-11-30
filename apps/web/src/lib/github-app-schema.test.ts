import { describe, expect, it } from "vitest";

import { enableGitHubAppWebhooksInput } from "./github-app-schema";

describe("enableGitHubAppWebhooksInput validation", () => {
  it("defaults rotateSecret to false and rejects unknown fields", () => {
    expect(enableGitHubAppWebhooksInput.parse({})).toStrictEqual({ rotateSecret: false });
    expect(enableGitHubAppWebhooksInput.safeParse({ secret: "x" }).success).toBeFalsy();
  });
});
