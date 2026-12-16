import { describe, expect, it, vi } from "vitest";

import { createOctokit, getRateLimitInfo, GITHUB_USER_AGENT, isGitHubHttpError } from "./client.js";
import {
  fetchReleasesPage,
  GitHubRateLimitError,
  GitHubRepositoryNotFoundError,
  hasNextLink,
  INITIAL_RELEASES_LIMIT,
  mapRelease,
  pollRepoReleases,
  validateAndFetchRepo,
} from "./poller.js";

const ETAG = 'W/"abc123"';

const release = (id: number, tag: string, extra: Record<string, unknown> = {}) => ({
  id,
  tag_name: tag,
  name: `Release ${tag}`,
  body: `Notes for ${tag}`,
  html_url: `https://github.com/acme/widget/releases/tag/${tag}`,
  prerelease: false,
  draft: false,
  created_at: "2026-10-01T00:00:00Z",
  published_at: "2026-10-02T00:00:00Z",
  ...extra,
});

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

/** Creates a mocked fetch that routes by URL path and records requests. */
const mockFetch = (handler: (url: URL, init: RequestInit) => Response) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    handler(urlOf(input), init ?? {}),
  );

const headerOf = (init: RequestInit, name: string): string | undefined => {
  const headers = init.headers as Record<string, string> | undefined;
  if (headers === undefined) {
    return undefined;
  }
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
};

describe(validateAndFetchRepo, () => {
  it("returns repository metadata, published releases and the exact ETag", async () => {
    const fetch = mockFetch((url) => {
      if (url.pathname === "/repos/acme/widget") {
        return json({
          id: 42,
          name: "widget",
          full_name: "acme/widget",
          description: "A widget",
          html_url: "https://github.com/acme/widget",
          stargazers_count: 1234,
          owner: { login: "acme", avatar_url: "https://avatars.example/acme" },
        });
      }
      if (url.pathname === "/repos/acme/widget/releases") {
        expect(url.searchParams.get("per_page")).toBe("20");
        return json(
          [
            release(3, "v2.0.0-rc.1", { prerelease: true }),
            release(99, "v2.0.0", { draft: true, published_at: null }),
            release(2, "v1.1.0", { name: null }),
            release(1, "v1.0.1"),
          ],
          { headers: { etag: ETAG } },
        );
      }
      return json({ message: "Not Found" }, { status: 404 });
    });

    const result = await validateAndFetchRepo("acme", "widget", undefined, {
      octokit: createOctokit({ fetch }),
    });

    expect(result.repository).toStrictEqual({
      githubRepoId: 42,
      owner: "acme",
      name: "widget",
      fullName: "acme/widget",
      description: "A widget",
      avatarUrl: "https://avatars.example/acme",
      htmlUrl: "https://github.com/acme/widget",
      starsCount: 1234,
    });
    expect({ etag: result.etag, rateLimitRemaining: result.rateLimitRemaining }).toStrictEqual({
      etag: ETAG,
      rateLimitRemaining: 4999,
    });
    expect(result.releases).toMatchObject([
      {
        githubReleaseId: 3n,
        semverType: "PRERELEASE",
        publishedAt: new Date("2026-10-02T00:00:00Z"),
      },
      {
        githubReleaseId: 2n,
        semverType: "MINOR",
        title: "v1.1.0",
        isDraft: false,
        isPrerelease: false,
      },
      { githubReleaseId: 1n, semverType: "PATCH" },
    ]);

    const firstInit = fetch.mock.calls[0]?.[1];
    expect(headerOf(firstInit ?? {}, "user-agent")).toContain(GITHUB_USER_AGENT);
  });

  it("throws GitHubRepositoryNotFoundError on 404", async () => {
    const fetch = mockFetch(() => json({ message: "Not Found" }, { status: 404 }));
    await expect(
      validateAndFetchRepo("acme", "missing", undefined, { octokit: createOctokit({ fetch }) }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);
  });

  it("throws GitHubRepositoryNotFoundError for private repositories", async () => {
    const fetch = mockFetch((url) => {
      if (url.pathname === "/repos/acme/secret") {
        return json({
          id: 99,
          name: "secret",
          full_name: "acme/secret",
          private: true,
          description: null,
          html_url: "https://github.com/acme/secret",
          stargazers_count: 0,
          owner: { avatar_url: "" },
        });
      }
      return json([]);
    });
    await expect(
      validateAndFetchRepo("acme", "secret", "gho_token", { octokit: createOctokit({ fetch }) }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);
  });

  it("throws GitHubRateLimitError when the quota is exhausted", async () => {
    const fetch = mockFetch(() =>
      json(
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798761600" },
        },
      ),
    );
    const error = await validateAndFetchRepo("acme", "widget", undefined, {
      octokit: createOctokit({ fetch }),
    }).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect((error as GitHubRateLimitError).resetAt).toStrictEqual(new Date(1_798_761_600 * 1000));
  });
});

describe(pollRepoReleases, () => {
  it("sends If-None-Match and returns NOT_MODIFIED on 304", async () => {
    const fetch = mockFetch((_url, init) => {
      expect(headerOf(init, "if-none-match")).toBe(ETAG);
      return new Response(null, {
        status: 304,
        headers: { etag: ETAG, "x-ratelimit-remaining": "4990" },
      });
    });

    const result = await pollRepoReleases({
      owner: "acme",
      name: "widget",
      lastEtag: ETAG,
      octokit: createOctokit({ fetch }),
    });

    expect(result).toStrictEqual({
      status: "NOT_MODIFIED",
      etag: ETAG,
      releases: [],
      rateLimitRemaining: 4990,
    });
  });

  it("returns UPDATED with mapped releases and the new ETag on 200", async () => {
    const fetch = mockFetch((url, init) => {
      expect(url.searchParams.get("per_page")).toBe("20");
      expect(headerOf(init, "if-none-match")).toBeUndefined();
      return json([release(10, "v3.0.0"), release(11, "v3.1.0", { draft: true })], {
        headers: { etag: '"new-etag"' },
      });
    });

    const result = await pollRepoReleases({
      owner: "acme",
      name: "widget",
      octokit: createOctokit({ fetch }),
    });

    expect(result.status).toBe("UPDATED");
    expect(result.etag).toBe('"new-etag"');
    expect(result.rateLimitRemaining).toBe(4999);
    expect(result.releases).toHaveLength(1);
    expect(result.releases[0]).toMatchObject({
      githubReleaseId: 10n,
      tagName: "v3.0.0",
      semverType: "MAJOR",
    });
  });

  it("passes the abort signal through to fetch", async () => {
    const controller = new AbortController();
    const fetch = mockFetch((_url, init) => {
      expect(init.signal).toBe(controller.signal);
      return json([]);
    });

    await pollRepoReleases({
      owner: "acme",
      name: "widget",
      signal: controller.signal,
      octokit: createOctokit({ fetch }),
    });

    expect(fetch).toHaveBeenCalledOnce();
  });
});

const LINK_NEXT =
  '<https://api.github.com/repositories/42/releases?per_page=100&page=3>; rel="next", ' +
  '<https://api.github.com/repositories/42/releases?per_page=100&page=9>; rel="last", ' +
  '<https://api.github.com/repositories/42/releases?per_page=100&page=1>; rel="first"';
const LINK_LAST_PAGE =
  '<https://api.github.com/repositories/42/releases?per_page=100&page=1>; rel="first", ' +
  '<https://api.github.com/repositories/42/releases?per_page=100&page=8>; rel="prev"';

describe(hasNextLink, () => {
  it("detects rel=next among other relations", () => {
    expect(hasNextLink(LINK_NEXT)).toBeTruthy();
    expect(hasNextLink('<https://x?page=2>; rel="next last"')).toBeTruthy();
    expect(hasNextLink("<https://x?page=2>; rel=next")).toBeTruthy();
  });

  it("is false on the last page or without a header", () => {
    expect(hasNextLink(LINK_LAST_PAGE)).toBeFalsy();
    expect(hasNextLink('<https://x?page=2>; rel="nextish"')).toBeFalsy();
    expect(hasNextLink(undefined)).toBeFalsy();
    expect(hasNextLink("")).toBeFalsy();
  });
});

describe(fetchReleasesPage, () => {
  it("requests the given page with 100 per page and no If-None-Match", async () => {
    const fetch = mockFetch((url, init) => {
      expect(url.pathname).toBe("/repos/acme/widget/releases");
      expect(url.searchParams.get("page")).toBe("2");
      expect(url.searchParams.get("per_page")).toBe("100");
      expect(headerOf(init, "if-none-match")).toBeUndefined();
      return json(
        [release(5, "v1.5.0"), release(4, "v1.4.0", { draft: true }), release(3, "v1.3.0")],
        {
          headers: {
            link: LINK_NEXT,
            "x-ratelimit-remaining": "4321",
            "x-ratelimit-reset": "1798761600",
          },
        },
      );
    });

    const result = await fetchReleasesPage({
      owner: "acme",
      name: "widget",
      page: 2,
      octokit: createOctokit({ fetch }),
    });

    expect(result.hasNextPage).toBeTruthy();
    expect(result.rateLimitRemaining).toBe(4321);
    expect(result.rateLimitResetAt).toStrictEqual(new Date(1_798_761_600 * 1000));
    // Drafts are filtered out.
    expect(result.releases.map((r) => r.githubReleaseId)).toStrictEqual([5n, 3n]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("reports the last page from the Link header, not the page length", async () => {
    const fetch = mockFetch(() =>
      json([release(1, "v1.0.0")], { headers: { link: LINK_LAST_PAGE } }),
    );
    const result = await fetchReleasesPage({
      owner: "acme",
      name: "widget",
      page: 9,
      perPage: 1,
      octokit: createOctokit({ fetch }),
    });
    expect(result.hasNextPage).toBeFalsy();
    expect(result.releases).toHaveLength(1);
  });

  it("returns hasNextPage false when there is no Link header", async () => {
    const fetch = mockFetch(() => json([]));
    const result = await fetchReleasesPage({
      owner: "acme",
      name: "widget",
      page: 1,
      octokit: createOctokit({ fetch }),
    });
    expect(result).toMatchObject({ releases: [], hasNextPage: false });
  });

  it("throws GitHubRepositoryNotFoundError on 404", async () => {
    const fetch = mockFetch(() => json({ message: "Not Found" }, { status: 404 }));
    await expect(
      fetchReleasesPage({
        owner: "acme",
        name: "missing",
        page: 1,
        octokit: createOctokit({ fetch }),
      }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);
  });

  it.each([
    [
      403,
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798761600" },
      new Date(1_798_761_600 * 1000),
    ],
    [429, { "x-ratelimit-reset": "1798761600" }, new Date(1_798_761_600 * 1000)],
    [
      403,
      { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" },
      new Date("Wed, 21 Oct 2026 07:28:00 GMT"),
    ],
  ])(
    "throws GitHubRateLimitError on %i with rate-limit headers",
    async (status, headers, expectedReset) => {
      const fetch = mockFetch(() =>
        json({ message: "API rate limit exceeded" }, { status, headers }),
      );
      const error = await fetchReleasesPage({
        owner: "acme",
        name: "widget",
        page: 3,
        octokit: createOctokit({ fetch }),
      }).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(GitHubRateLimitError);
      expect((error as GitHubRateLimitError).resetAt).toStrictEqual(expectedReset);
    },
  );

  it("throws GitHubRateLimitError on 403 with numeric retry-after", async () => {
    const before = Date.now();
    const fetch = mockFetch(() =>
      json({ message: "secondary rate limit" }, { status: 403, headers: { "retry-after": "45" } }),
    );
    const error = await fetchReleasesPage({
      owner: "acme",
      name: "widget",
      page: 1,
      octokit: createOctokit({ fetch }),
    }).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect((error as GitHubRateLimitError).resetAt?.getTime()).toBeGreaterThanOrEqual(
      before + 44_000,
    );
  });
});

describe("getRateLimitInfo & isGitHubHttpError", () => {
  it("handles undefined, empty, array, numeric, and non-numeric headers", () => {
    expect(getRateLimitInfo(undefined)).toStrictEqual({
      limit: null,
      remaining: null,
      resetAt: null,
    });
    expect(getRateLimitInfo({})).toStrictEqual({ limit: null, remaining: null, resetAt: null });
    expect(
      getRateLimitInfo({
        "x-ratelimit-limit": ["5000", "100"],
        "x-ratelimit-remaining": 42,
        "x-ratelimit-reset": "1700000000",
      }),
    ).toStrictEqual({
      limit: 5000,
      remaining: 42,
      resetAt: new Date(1_700_000_000 * 1000),
    });
    expect(
      getRateLimitInfo({
        "x-ratelimit-limit": "",
        "x-ratelimit-remaining": "not-a-number",
        "x-ratelimit-reset": null,
      }),
    ).toStrictEqual({ limit: null, remaining: null, resetAt: null });
  });

  it.each([null, undefined, "404", 404, {}, { status: "404" }])(
    "returns false when error is %j",
    (candidate) => {
      expect(isGitHubHttpError(candidate)).toBeFalsy();
    },
  );

  it("checks whether an error has a numeric status", () => {
    expect(isGitHubHttpError({ status: 404 })).toBeTruthy();
  });
});

describe("edge cases in mapRelease, hasNextLink, validateAndFetchRepo & pollRepoReleases", () => {
  it("mapRelease falls back to created_at, tag_name on whitespace name, and empty body", () => {
    const mapped = mapRelease(
      release(7, "v1.0.0", {
        name: "   ",
        body: null,
        published_at: null,
        created_at: "2026-09-15T00:00:00Z",
      }),
    );
    expect(mapped.title).toBe("v1.0.0");
    expect(mapped.bodyMarkdown).toBe("");
    expect(mapped.publishedAt).toStrictEqual(new Date("2026-09-15T00:00:00Z"));
  });

  it("GitHubRateLimitError formats message with and without resetAt", () => {
    const withoutReset = new GitHubRateLimitError(null);
    expect(withoutReset.resetAt).toBeNull();
    expect(withoutReset.message).toBe("GitHub API rate limit exceeded.");
  });

  it("hasNextLink supports array header values", () => {
    expect(
      hasNextLink(['<https://x?page=1>; rel="prev"', '<https://x?page=3>; rel="next"']),
    ).toBeTruthy();
    expect(hasNextLink(['<https://x?page=1>; rel="prev"'])).toBeFalsy();
  });

  it("validateAndFetchRepo caps published releases at INITIAL_RELEASES_LIMIT and maps empty avatar_url to null", async () => {
    const fetch = mockFetch((url) => {
      if (url.pathname === "/repos/acme/widget") {
        return json({
          id: 42,
          name: "widget",
          full_name: "acme/widget",
          description: null,
          html_url: "https://github.com/acme/widget",
          stargazers_count: 0,
          owner: { login: "acme", avatar_url: "" },
        });
      }
      const releases = Array.from({ length: 15 }, (_, i) => release(i + 1, `v1.0.${i}`));
      return json(releases);
    });
    const result = await validateAndFetchRepo("acme", "widget", undefined, {
      octokit: createOctokit({ fetch }),
    });
    expect(result.repository.avatarUrl).toBeNull();
    expect(result.etag).toBeNull();
    expect(result.releases).toHaveLength(INITIAL_RELEASES_LIMIT);
  });

  it("pollRepoReleases handles 304 without lastEtag, 200 without ETag, and 404/429 errors", async () => {
    const notModFetch = mockFetch(() => new Response(null, { status: 304 }));
    const notMod = await pollRepoReleases({
      owner: "acme",
      name: "widget",
      octokit: createOctokit({ fetch: notModFetch }),
    });
    expect(notMod).toStrictEqual({
      status: "NOT_MODIFIED",
      etag: null,
      releases: [],
      rateLimitRemaining: null,
    });

    const okNoEtagFetch = mockFetch(() => json([release(1, "v1.0.0")]));
    const updated = await pollRepoReleases({
      owner: "acme",
      name: "widget",
      octokit: createOctokit({ fetch: okNoEtagFetch }),
    });
    expect(updated.etag).toBeNull();

    const notFoundFetch = mockFetch(() => json({ message: "Not Found" }, { status: 404 }));
    await expect(
      pollRepoReleases({
        owner: "acme",
        name: "widget",
        octokit: createOctokit({ fetch: notFoundFetch }),
      }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);

    const rateLimitFetch = mockFetch(() => json({ message: "Too Many Requests" }, { status: 429 }));
    await expect(
      pollRepoReleases({
        owner: "acme",
        name: "widget",
        octokit: createOctokit({ fetch: rateLimitFetch }),
      }),
    ).rejects.toBeInstanceOf(GitHubRateLimitError);
  });
});
