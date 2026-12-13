import { beforeEach, describe, expect, it, vi } from "vitest";

class GitHubRateLimitError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "GitHubRateLimitError";
  }
}

vi.mock("@repopulse/db", () => ({
  prisma: { instanceSettings: { upsert: vi.fn() } },
  INSTANCE_SETTINGS_ID: 1,
  encryptToken: (value: string) => `enc(${value})`,
}));
vi.mock("@repopulse/github", () => ({ GitHubRateLimitError }));

const { completeManifestCallback, createManifestState, statesMatch } = await import("./github-app");

const APP = {
  id: 42,
  slug: "repopulse-test",
  name: "RepoPulse (test)",
  clientId: "Iv1.abc",
  clientSecret: "client-secret",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nkey\n-----END RSA PRIVATE KEY-----",
  webhookSecret: "hook-secret",
  owner: "admin",
  htmlUrl: "https://github.com/apps/repopulse-test",
};

const convert = vi.fn();
const save = vi.fn();

describe("github-app", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    convert.mockResolvedValue(APP);
    save.mockResolvedValue(undefined);
  });

  describe("statesMatch", () => {
    it("matches identical values and rejects mismatches or empty values", () => {
      const state = createManifestState();
      expect(statesMatch(state, state)).toBeTruthy();
      expect(statesMatch(state, `${state}x`)).toBeFalsy();
      expect(statesMatch(state, "short")).toBeFalsy();
      expect(statesMatch(undefined, state)).toBeFalsy();
      expect(statesMatch(state, null)).toBeFalsy();
    });

    it("rejects empty strings", () => {
      expect(statesMatch("", "")).toBeFalsy();
    });

    it("creates unguessable states", () => {
      expect(createManifestState()).not.toBe(createManifestState());
      expect(createManifestState()).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    });
  });

  describe("completeManifestCallback", () => {
    it("exchanges the code and stores the App when the state matches", async () => {
      const target = await completeManifestCallback(
        { code: "abc123", state: "s1", cookieState: "s1" },
        { convert, save },
      );
      expect(target).toBe("/admin/github-app?created=1");
      expect(convert).toHaveBeenCalledWith("abc123");
      expect(save).toHaveBeenCalledWith(APP);
    });

    it.each([
      ["no cookie", { code: "abc", state: "s1", cookieState: undefined }],
      ["no state", { code: "abc", state: null, cookieState: "s1" }],
      ["a different state", { code: "abc", state: "s2", cookieState: "s1" }],
    ])("refuses %s without calling GitHub", async (_label, input) => {
      await expect(completeManifestCallback(input, { convert, save })).resolves.toBe(
        "/admin/github-app?error=state",
      );
      expect(convert).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    });

    it("needs a code", async () => {
      await expect(
        completeManifestCallback({ code: " ", state: "s1", cookieState: "s1" }, { convert, save }),
      ).resolves.toBe("/admin/github-app?error=code");
      expect(convert).not.toHaveBeenCalled();
    });

    it("maps failures to fixed error codes, never to GitHub's message", async () => {
      convert.mockRejectedValueOnce(new Error("secret details"));
      await expect(
        completeManifestCallback(
          { code: "abc", state: "s1", cookieState: "s1" },
          { convert, save },
        ),
      ).resolves.toBe("/admin/github-app?error=conversion");
      convert.mockRejectedValueOnce(new GitHubRateLimitError("rate limited"));
      await expect(
        completeManifestCallback(
          { code: "abc", state: "s1", cookieState: "s1" },
          { convert, save },
        ),
      ).resolves.toBe("/admin/github-app?error=rate_limited");
      save.mockRejectedValue(new Error("db down"));
      await expect(
        completeManifestCallback(
          { code: "abc", state: "s1", cookieState: "s1" },
          { convert, save },
        ),
      ).resolves.toBe("/admin/github-app?error=unknown");
      expect(save).toHaveBeenCalledTimes(3);
    });

    it("retries transient save errors and succeeds when a retry commits", async () => {
      save
        .mockRejectedValueOnce(new Error("transient 1"))
        .mockRejectedValueOnce(new Error("transient 2"))
        .mockResolvedValueOnce(undefined);

      await expect(
        completeManifestCallback(
          { code: "abc", state: "s1", cookieState: "s1" },
          { convert, save },
        ),
      ).resolves.toBe("/admin/github-app?created=1");
      expect(save).toHaveBeenCalledTimes(3);
    });

    it("verifies consumeState and preflight hooks before calling convert", async () => {
      const consumeState = vi.fn().mockResolvedValueOnce(false);
      const preflight = vi.fn().mockResolvedValue(undefined);
      await expect(
        completeManifestCallback(
          { code: "abc", state: "s1", cookieState: "s1" },
          { consumeState, preflight, convert, save },
        ),
      ).resolves.toBe("/admin/github-app?error=state");
      expect(consumeState).toHaveBeenCalledWith("s1");
      expect(preflight).not.toHaveBeenCalled();
      expect(convert).not.toHaveBeenCalled();

      consumeState.mockResolvedValueOnce(true);
      preflight.mockRejectedValueOnce(new Error("db offline"));
      await expect(
        completeManifestCallback(
          { code: "abc", state: "s1", cookieState: "s1" },
          { consumeState, preflight, convert, save },
        ),
      ).resolves.toBe("/admin/github-app?error=unknown");
      expect(convert).not.toHaveBeenCalled();
    });
  });
});
