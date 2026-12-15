import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = {
  gitHubApp: { findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn() },
};
const decryptToken = vi.fn();

vi.mock("@repopulse/db", () => ({
  prisma,
  GITHUB_APP_SELECT: {},
  decryptToken,
}));

const { getGitHubAppViewByAppId, isGitHubAppConfigured, listGitHubAppViews } =
  await import("./github-app");

describe("github-app queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("listGitHubAppViews & getGitHubAppViewByAppId", () => {
    it("computes ownedByOrganization based on viewerLogin and reports keyReadable: false when decryptToken throws", async () => {
      const row = {
        id: "app_1",
        appId: 42,
        slug: "repopulse-app",
        clientId: "Iv1.123",
        owner: "acme-org",
        privateKeyEncrypted: "enc(pem)",
        webhookSecretEncrypted: "enc(secret)",
      };
      prisma.gitHubApp.findMany.mockResolvedValue([row]);
      prisma.gitHubApp.findUnique.mockResolvedValue(row);

      // Viewer is "alice" !== "acme-org" -> organization settings URL, and key is readable
      decryptToken.mockReturnValueOnce("pem");
      const [orgView] = await listGitHubAppViews("alice");
      expect(orgView).toStrictEqual({
        id: "app_1",
        appId: 42,
        slug: "repopulse-app",
        clientId: "Iv1.123",
        owner: "acme-org",
        keyReadable: true,
        webhookSecretSaved: true,
        publicUrl: "https://github.com/apps/repopulse-app",
        settingsUrl: "https://github.com/organizations/acme-org/settings/apps/repopulse-app",
      });

      // Viewer matches owner case-insensitively -> personal settings URL, and corrupt key -> keyReadable: false
      decryptToken.mockImplementationOnce(() => {
        throw new Error("bad cipher");
      });
      const personalView = await getGitHubAppViewByAppId(42, "ACME-ORG");
      expect(personalView).toMatchObject({
        appId: 42,
        keyReadable: false,
        settingsUrl: "https://github.com/settings/apps/repopulse-app",
      });
    });

    it("checks whether at least one GitHub App is configured without decrypting", async () => {
      prisma.gitHubApp.count.mockResolvedValueOnce(0);
      await expect(isGitHubAppConfigured()).resolves.toBeFalsy();

      prisma.gitHubApp.count.mockResolvedValueOnce(2);
      await expect(isGitHubAppConfigured()).resolves.toBeTruthy();
      expect(decryptToken).not.toHaveBeenCalled();
    });
  });
});
