import { describe, expect, it, vi } from "vitest";

import { createOctokit } from "./client.js";
import { GitHubRateLimitError, GitHubRepositoryNotFoundError } from "./poller.js";
import { fetchRepoTree, mapRepoTree } from "./tree.js";

const json = (body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) =>
  Response.json(body, {
    status: init.status ?? 200,
    headers: {
      "content-type": "application/json",
      "x-ratelimit-remaining": "4999",
      ...init.headers,
    },
  });

const urlOf = (input: string | URL | Request): URL => {
  if (typeof input === "string") {
    return new URL(input);
  }
  return input instanceof URL ? input : new URL(input.url);
};

const mockFetch = (handler: (url: URL) => Response) =>
  vi.fn(async (input: string | URL | Request) => handler(urlOf(input)));

const TREE = {
  truncated: false,
  tree: [
    { path: "README.md", type: "blob" },
    { path: "packages", type: "tree" },
    { path: "packages/cli", type: "tree" },
    { path: "packages/cli/index.ts", type: "blob" },
    { path: "vendor/lib", type: "commit" },
    { path: "vendor", type: "tree" },
    { path: "odd", type: "tag" },
    { type: "blob" },
  ],
};

describe(mapRepoTree, () => {
  it("splits folders and files, sorted, keeping submodules as files", () => {
    expect(mapRepoTree("main", TREE)).toStrictEqual({
      defaultBranch: "main",
      dirs: ["packages", "packages/cli", "vendor"],
      files: ["README.md", "packages/cli/index.ts", "vendor/lib"],
      truncated: false,
    });
  });

  it("keeps the shallowest entries, folders first, when capping", () => {
    expect(mapRepoTree("main", TREE, 4)).toStrictEqual({
      defaultBranch: "main",
      dirs: ["packages", "packages/cli", "vendor"],
      files: ["README.md"],
      truncated: true,
    });
    expect(mapRepoTree("main", TREE, 2).dirs).toStrictEqual(["packages", "vendor"]);
    expect(mapRepoTree("main", TREE, 2).files).toStrictEqual([]);
  });

  it("passes GitHub's truncated flag through", () => {
    expect(mapRepoTree("main", { tree: [], truncated: true }).truncated).toBeTruthy();
    expect(mapRepoTree("main", {}).truncated).toBeFalsy();
  });
});

describe(fetchRepoTree, () => {
  it("reads the default branch, then its recursive tree", async () => {
    const fetch = mockFetch((url) => {
      if (url.pathname === "/repos/acme/widget") {
        return json({ default_branch: "trunk" });
      }
      if (url.pathname === "/repos/acme/widget/git/trees/trunk") {
        expect(url.searchParams.get("recursive")).toBe("1");
        return json(TREE);
      }
      return json({ message: "Not Found" }, { status: 404 });
    });
    const tree = await fetchRepoTree({
      owner: "acme",
      name: "widget",
      octokit: createOctokit({ fetch }),
    });
    expect(tree.defaultBranch).toBe("trunk");
    expect(tree.dirs).toStrictEqual(["packages", "packages/cli", "vendor"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns an empty tree for an empty repository or unborn default branch", async () => {
    for (const status of [409, 404]) {
      const fetch = mockFetch((url) =>
        url.pathname === "/repos/acme/widget"
          ? json({ default_branch: "main" })
          : json({ message: "Empty or unborn" }, { status }),
      );
      await expect(
        fetchRepoTree({ owner: "acme", name: "widget", octokit: createOctokit({ fetch }) }),
      ).resolves.toStrictEqual({
        defaultBranch: "main",
        dirs: [],
        files: [],
        truncated: false,
      });
    }
  });

  it("maps a missing repository and rate limits on repo or tree fetch", async () => {
    const missing = mockFetch(() => json({ message: "Not Found" }, { status: 404 }));
    await expect(
      fetchRepoTree({ owner: "acme", name: "nope", octokit: createOctokit({ fetch: missing }) }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);

    const limited = mockFetch(() =>
      json(
        { message: "API rate limit exceeded" },
        { status: 403, headers: { "x-ratelimit-remaining": "0" } },
      ),
    );
    await expect(
      fetchRepoTree({ owner: "acme", name: "widget", octokit: createOctokit({ fetch: limited }) }),
    ).rejects.toBeInstanceOf(GitHubRateLimitError);

    const treeLimited = mockFetch((url) =>
      url.pathname === "/repos/acme/widget"
        ? json({ default_branch: "main" })
        : json({ message: "rate limit" }, { status: 429 }),
    );
    await expect(
      fetchRepoTree({
        owner: "acme",
        name: "widget",
        octokit: createOctokit({ fetch: treeLimited }),
      }),
    ).rejects.toBeInstanceOf(GitHubRateLimitError);
  });

  it("throws GitHubRepositoryNotFoundError for private repositories without fetching the tree", async () => {
    const fetch = mockFetch(() => json({ private: true, default_branch: "main" }));
    await expect(
      fetchRepoTree({
        owner: "acme",
        name: "secret",
        accessToken: "gho_token",
        octokit: createOctokit({ fetch }),
      }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
