import { describe, expect, it } from "vitest";

import { enableGitHubAppWebhooksInput, removeGitHubAppInput } from "./github-app-schema";

describe("enableGitHubAppWebhooksInput validation", () => {
  it("requires appId, defaults rotateSecret to false and rejects unknown fields", () => {
    expect(enableGitHubAppWebhooksInput.parse({ appId: 42 })).toStrictEqual({
      appId: 42,
      rotateSecret: false,
    });
    expect(enableGitHubAppWebhooksInput.safeParse({}).success).toBeFalsy();
    expect(enableGitHubAppWebhooksInput.safeParse({ appId: 42, secret: "x" }).success).toBeFalsy();
  });

  it("validates removeGitHubAppInput", () => {
    expect(removeGitHubAppInput.parse({ appId: 42 })).toStrictEqual({ appId: 42 });
    expect(removeGitHubAppInput.safeParse({ appId: 0 }).success).toBeFalsy();
  });
});
