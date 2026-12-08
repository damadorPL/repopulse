import { describe, expect, it, vi } from "vitest";

import { createOctokit } from "./client.js";
import { GitHubRateLimitError, GitHubRepositoryNotFoundError } from "./poller.js";
import {
  buildTagChangelog,
  compareCommits,
  fetchRecentTags,
  mapGraphqlTag,
  mapTag,
  subjectOf,
  TAG_CHANGELOG_MAX_COMMITS,
} from "./tags.js";
import type { GitTag } from "./tags.js";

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

const mockFetch = (handler: (url: URL, init: RequestInit) => Response) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    handler(urlOf(input), init ?? {}),
  );

const commit = (oid: string, date: string, message = `commit ${oid}`) => ({
  __typename: "Commit",
  oid,
  url: `https://github.com/acme/widget/commit/${oid}`,
  message,
  committedDate: date,
});

describe(fetchRecentTags, () => {
  it("queries refs/tags by commit date and maps lightweight and annotated tags", async () => {
    const fetch = mockFetch((url, init) => {
      expect(url.pathname).toBe("/graphql");
      const body = JSON.parse(typeof init.body === "string" ? init.body : "") as {
        query: string;
        variables: Record<string, unknown>;
      };
      expect(body.query).toContain('refPrefix: "refs/tags/"');
      expect(body.query).toContain("TAG_COMMIT_DATE");
      expect(body.variables).toStrictEqual({ owner: "acme", name: "widget", first: 20 });
      return json({
        data: {
          repository: {
            refs: {
              nodes: [
                {
                  name: "v2.0.0",
                  target: {
                    __typename: "Tag",
                    message: "Version 2\n\nBig one.\n",
                    tagger: { date: "2026-10-30T10:00:00Z" },
                    target: commit("bbbbbbbbbb", "2026-10-29T09:00:00Z"),
                  },
                },
                { name: "v1.9.0", target: commit("aaaaaaaaaa", "2026-10-01T00:00:00Z") },
                { name: "tree-tag", target: { __typename: "Tree" } },
              ],
            },
          },
        },
      });
    });

    const tags = await fetchRecentTags({
      owner: "acme",
      name: "widget",
      accessToken: "t",
      octokit: createOctokit({ fetch }),
    });

    expect(tags).toStrictEqual([
      {
        name: "v2.0.0",
        sha: "bbbbbbbbbb",
        commitUrl: "https://github.com/acme/widget/commit/bbbbbbbbbb",
        commitMessage: "commit bbbbbbbbbb",
        commitDate: new Date("2026-10-29T09:00:00Z"),
        message: "Version 2\n\nBig one.",
        taggerDate: new Date("2026-10-30T10:00:00Z"),
      },
      {
        name: "v1.9.0",
        sha: "aaaaaaaaaa",
        commitUrl: "https://github.com/acme/widget/commit/aaaaaaaaaa",
        commitMessage: "commit aaaaaaaaaa",
        commitDate: new Date("2026-10-01T00:00:00Z"),
        message: null,
        taggerDate: null,
      },
    ]);
  });

  it("maps a missing repository to GitHubRepositoryNotFoundError", async () => {
    const fetch = mockFetch(() =>
      json({
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
      }),
    );
    await expect(
      fetchRecentTags({
        owner: "acme",
        name: "gone",
        accessToken: "t",
        octokit: createOctokit({ fetch }),
      }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);
  });

  it("maps a GraphQL RATE_LIMITED error to GitHubRateLimitError", async () => {
    const fetch = mockFetch(() =>
      json(
        { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
        { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798761600" } },
      ),
    );
    const error = await fetchRecentTags({
      owner: "acme",
      name: "widget",
      accessToken: "t",
      octokit: createOctokit({ fetch }),
    }).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect((error as GitHubRateLimitError).resetAt).toStrictEqual(new Date(1_798_761_600 * 1000));
  });

  it("maps HTTP 404, 429 and 403 rate limits and rethrows unknown GraphQL errors", async () => {
    const http404 = mockFetch(() => json({ message: "Not Found" }, { status: 404 }));
    await expect(
      fetchRecentTags({
        owner: "acme",
        name: "widget",
        accessToken: "t",
        octokit: createOctokit({ fetch: http404 }),
      }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);

    for (const [status, headers] of [
      [429, {}],
      [403, { "x-ratelimit-remaining": "0" }],
      [403, { "retry-after": "30" }],
      [403, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }],
    ] as const) {
      const rateFetch = mockFetch(() => json({ message: "rate limit" }, { status, headers }));
      await expect(
        fetchRecentTags({
          owner: "acme",
          name: "widget",
          accessToken: "t",
          octokit: createOctokit({ fetch: rateFetch }),
        }),
      ).rejects.toBeInstanceOf(GitHubRateLimitError);
    }

    const unknownGql = mockFetch(() =>
      json({ data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] }),
    );
    await expect(
      fetchRecentTags({
        owner: "acme",
        name: "widget",
        accessToken: "t",
        octokit: createOctokit({ fetch: unknownGql }),
      }),
    ).rejects.toThrow(/Resource not accessible/u);
  });
});

describe("mapGraphqlTag & subjectOf", () => {
  it("returns null for an annotated tag targeting a non-Commit and maps whitespace-only message to null", () => {
    expect(
      mapGraphqlTag({
        name: "v1.0.0",
        target: {
          __typename: "Tag",
          message: "tag tree",
          tagger: null,
          target: { __typename: "Tree" },
        },
      }),
    ).toBeNull();

    const mapped = mapGraphqlTag({
      name: "v1.0.0",
      target: {
        __typename: "Tag",
        message: "   \n  ",
        tagger: null,
        target: commit("aaaaaaaaaa", "2026-10-01T00:00:00Z"),
      },
    });
    expect(mapped?.message).toBeNull();
    expect(mapped?.taggerDate).toBeNull();
  });

  it("truncates subjects over 200 chars and strips CRLF", () => {
    expect(subjectOf("first line\r\nsecond line")).toBe("first line");
    const long = "a".repeat(250);
    const truncated = subjectOf(long);
    expect(truncated).toHaveLength(200);
    expect(truncated.endsWith("…")).toBeTruthy();
  });
});

describe(compareCommits, () => {
  it("requests base...head and returns commits newest first", async () => {
    const fetch = mockFetch((url) => {
      expect(decodeURIComponent(url.pathname)).toBe("/repos/acme/widget/compare/v1.0.0...v1.1.0");
      return json({
        html_url: "https://github.com/acme/widget/compare/v1.0.0...v1.1.0",
        total_commits: 2,
        commits: [
          {
            sha: "1111111aaa",
            html_url: "https://github.com/acme/widget/commit/1111111aaa",
            commit: { message: "Older\n\nbody" },
            author: null,
          },
          {
            sha: "2222222bbb",
            html_url: "https://github.com/acme/widget/commit/2222222bbb",
            commit: { message: "Newer" },
            author: { login: "octo" },
          },
        ],
      });
    });

    const result = await compareCommits({
      owner: "acme",
      name: "widget",
      base: "v1.0.0",
      head: "v1.1.0",
      octokit: createOctokit({ fetch }),
    });

    expect(result).toStrictEqual({
      base: "v1.0.0",
      htmlUrl: "https://github.com/acme/widget/compare/v1.0.0...v1.1.0",
      totalCommits: 2,
      commits: [
        {
          sha: "2222222bbb",
          subject: "Newer",
          htmlUrl: "https://github.com/acme/widget/commit/2222222bbb",
          authorLogin: "octo",
        },
        {
          sha: "1111111aaa",
          subject: "Older",
          htmlUrl: "https://github.com/acme/widget/commit/1111111aaa",
          authorLogin: null,
        },
      ],
    });
  });

  it("maps 404 to GitHubRepositoryNotFoundError", async () => {
    const fetch = mockFetch(() => json({ message: "Not Found" }, { status: 404 }));
    await expect(
      compareCommits({
        owner: "acme",
        name: "widget",
        base: "a",
        head: "b",
        octokit: createOctokit({ fetch }),
      }),
    ).rejects.toBeInstanceOf(GitHubRepositoryNotFoundError);
  });
});

const TAG: GitTag = {
  name: "v1.1.0",
  sha: "abcdef1234567",
  commitUrl: "https://github.com/acme/widget/commit/abcdef1234567",
  commitMessage: "Bump version\n\ndetails",
  commitDate: new Date("2026-10-02T00:00:00Z"),
  message: null,
  taggerDate: null,
};

describe(buildTagChangelog, () => {
  it("lists commits since the previous tag with the comparison link", () => {
    const body = buildTagChangelog(
      { ...TAG, message: "Release 1.1" },
      {
        base: "v1.0.0",
        htmlUrl: "https://github.com/acme/widget/compare/v1.0.0...v1.1.0",
        totalCommits: 1,
        commits: [
          {
            sha: "2222222bbb",
            subject: "Add feature",
            htmlUrl: "https://x/c/2",
            authorLogin: "octo",
          },
        ],
      },
    );
    expect(body).toBe(
      [
        "Release 1.1",
        "### Commits since `v1.0.0`",
        "- [`2222222`](https://x/c/2) Add feature — @octo",
        "[Compare `v1.0.0...v1.1.0` on GitHub](https://github.com/acme/widget/compare/v1.0.0...v1.1.0) · 1 commit",
      ].join("\n\n"),
    );
  });

  it("caps the commit list and counts the rest", () => {
    const commits = Array.from({ length: 100 }, (_, i) => ({
      sha: `${i}`.padStart(7, "0"),
      subject: `c${i}`,
      htmlUrl: "u",
      authorLogin: null,
    }));
    const body = buildTagChangelog(TAG, {
      base: "v1.0.0",
      htmlUrl: "u",
      totalCommits: 340,
      commits,
    });
    expect(body.match(/^- \[/gmu)).toHaveLength(TAG_CHANGELOG_MAX_COMMITS);
    expect(body).toContain(`- …and ${340 - TAG_CHANGELOG_MAX_COMMITS} more commits`);
  });

  it("falls back to the tagged commit without a previous tag", () => {
    expect(buildTagChangelog(TAG, null)).toBe(
      "### Tagged commit\n\n- [`abcdef1`](https://github.com/acme/widget/commit/abcdef1234567) Bump version",
    );
  });

  it("handles 0 commits between tags and empty commit subject", () => {
    const emptyCompare = buildTagChangelog(TAG, {
      base: "v1.0.0",
      htmlUrl: "https://github.com/acme/widget/compare/v1.0.0...v1.1.0",
      totalCommits: 0,
      commits: [],
    });
    expect(emptyCompare).toContain("_No commits between these tags._");
    expect(emptyCompare).toContain("0 commits");

    const blankSubject = buildTagChangelog({ ...TAG, commitMessage: "   " }, null);
    expect(blankSubject).toContain("(no message)");
  });
});

describe(mapTag, () => {
  it("maps to the Release row shape", () => {
    expect(
      mapTag({ ...TAG, name: "v2.0.0-rc.1" }, "https://github.com/acme/widget/", "body"),
    ).toStrictEqual({
      source: "TAG",
      githubReleaseId: null,
      tagSha: "abcdef1234567",
      tagName: "v2.0.0-rc.1",
      title: "v2.0.0-rc.1",
      bodyMarkdown: "body",
      htmlUrl: "https://github.com/acme/widget/releases/tag/v2.0.0-rc.1",
      isPrerelease: true,
      isDraft: false,
      semverType: "PRERELEASE",
      publishedAt: new Date("2026-10-02T00:00:00Z"),
    });
  });

  it("prefers the annotation subject and tagger date", () => {
    const mapped = mapTag(
      {
        ...TAG,
        name: "release/2.0",
        message: "Two point oh\n\nnotes",
        taggerDate: new Date("2026-10-05T00:00:00Z"),
      },
      "https://github.com/acme/widget",
      "",
    );
    expect(mapped).toMatchObject({
      title: "Two point oh",
      publishedAt: new Date("2026-10-05T00:00:00Z"),
      htmlUrl: "https://github.com/acme/widget/releases/tag/release%2F2.0",
      semverType: "MAJOR",
      isPrerelease: false,
    });
  });
});
