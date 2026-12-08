import type { Octokit } from "@octokit/rest";

import { createOctokit, getRateLimitInfo, isGitHubHttpError } from "./client.js";
import type { ResponseHeaders } from "./client.js";
import { classifySemver } from "./parser.js";
import type { SemverType } from "./parser.js";
import {
  GitHubRateLimitError,
  GitHubRepositoryNotFoundError,
  parseRetryAfter,
  toRateLimitError,
} from "./poller.js";
import { trimTrailingChar } from "./text.js";

/** Tags read per poll (the tag counterpart of `RELEASES_PAGE_SIZE`). */
const TAGS_PAGE_SIZE = 20;
/** Commit lines shown in a tag changelog before "…and N more". */
export const TAG_CHANGELOG_MAX_COMMITS = 50;
const COMPARE_PAGE_SIZE = 100;
const SUBJECT_MAX_LENGTH = 200;

export interface GitTag {
  name: string;
  /** Tagged commit. */
  sha: string;
  commitUrl: string;
  commitMessage: string;
  commitDate: Date;
  /** Annotated tags only. */
  message: string | null;
  taggerDate: Date | null;
}

interface CompareCommit {
  sha: string;
  subject: string;
  htmlUrl: string;
  authorLogin: string | null;
}

export interface CompareResult {
  base: string;
  htmlUrl: string;
  totalCommits: number;
  /** Newest first, at most one page (100). */
  commits: CompareCommit[];
}

/** A tag in the `Release` row shape (`source = TAG`). */
export interface MappedTag {
  source: "TAG";
  githubReleaseId: null;
  tagSha: string;
  tagName: string;
  title: string;
  bodyMarkdown: string;
  htmlUrl: string;
  isPrerelease: boolean;
  isDraft: false;
  semverType: SemverType;
  publishedAt: Date;
}

// ---------------------------------------------------------------------------
// GraphQL: newest tags
// ---------------------------------------------------------------------------

// GraphQL query for recent tags
const RECENT_TAGS_QUERY = `
  query RecentTags($owner: String!, $name: String!, $first: Int!) {
    repository(owner: $owner, name: $name) {
      refs(refPrefix: "refs/tags/", first: $first, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
        nodes {
          name
          target {
            __typename
            ... on Commit {
              oid
              url
              message
              committedDate
            }
            ... on Tag {
              message
              tagger {
                date
              }
              target {
                __typename
                ... on Commit {
                  oid
                  url
                  message
                  committedDate
                }
              }
            }
          }
        }
      }
    }
  }
`;

interface GraphqlCommit {
  __typename: "Commit";
  oid: string;
  url: string;
  message: string;
  committedDate: string;
}

interface GraphqlTagNode {
  name: string;
  target:
    | GraphqlCommit
    | {
        __typename: "Tag";
        message: string | null;
        tagger: { date: string | null } | null;
        target: GraphqlCommit | { __typename: string };
      }
    | { __typename: string };
}

interface RecentTagsResponse {
  repository: { refs: { nodes: GraphqlTagNode[] } | null } | null;
}

const isCommit = (target: { __typename: string }): target is GraphqlCommit =>
  target.__typename === "Commit";

/** Tags pointing at a commit (directly or through an annotated tag). Tags of trees/blobs are skipped. */
export const mapGraphqlTag = (node: GraphqlTagNode): GitTag | null => {
  const { target } = node;
  if (isCommit(target)) {
    return {
      name: node.name,
      sha: target.oid,
      commitUrl: target.url,
      commitMessage: target.message,
      commitDate: new Date(target.committedDate),
      message: null,
      taggerDate: null,
    };
  }
  if (target.__typename === "Tag" && "target" in target && isCommit(target.target)) {
    const commit = target.target;
    const rawMessage = target.message?.trim();
    const message = rawMessage !== undefined && rawMessage.length > 0 ? rawMessage : null;
    const taggerDateRaw = target.tagger?.date;
    return {
      name: node.name,
      sha: commit.oid,
      commitUrl: commit.url,
      commitMessage: commit.message,
      commitDate: new Date(commit.committedDate),
      message,
      taggerDate:
        taggerDateRaw !== undefined && taggerDateRaw !== null && taggerDateRaw !== ""
          ? new Date(taggerDateRaw)
          : null,
    };
  }
  return null;
};

interface GraphqlErrorLike {
  name: string;
  errors?: { type?: string }[];
  headers?: ResponseHeaders;
}

const isGraphqlResponseError = (error: unknown): error is GraphqlErrorLike =>
  typeof error === "object" &&
  error !== null &&
  (error as { name?: unknown }).name === "GraphqlResponseError";

/** Converts GraphQL and HTTP errors into the same typed errors as the REST helpers. */
const rethrowTagError: (error: unknown, owner: string, name: string) => never = (
  error,
  owner,
  name,
) => {
  if (isGraphqlResponseError(error)) {
    const types = new Set((error.errors ?? []).map((e) => e.type));
    if (types.has("RATE_LIMITED")) {
      throw new GitHubRateLimitError(
        getRateLimitInfo(error.headers).resetAt ?? parseRetryAfter(error.headers),
      );
    }
    if (types.has("NOT_FOUND")) {
      throw new GitHubRepositoryNotFoundError(owner, name);
    }
  }
  const rateLimited = toRateLimitError(error);
  if (rateLimited) {
    throw rateLimited;
  }
  if (isGitHubHttpError(error) && error.status === 404) {
    throw new GitHubRepositoryNotFoundError(owner, name);
  }
  throw error;
};

/**
 * The newest tags by commit date, newest first. GraphQL, because the REST tags endpoint returns
 * no dates and no defined order. GraphQL requires a token.
 */
export const fetchRecentTags = async (params: {
  owner: string;
  name: string;
  first?: number;
  accessToken: string;
  octokit?: Octokit;
  signal?: AbortSignal;
}): Promise<GitTag[]> => {
  const { owner, name, first = TAGS_PAGE_SIZE } = params;
  const octokit = params.octokit ?? createOctokit({ accessToken: params.accessToken });
  try {
    const data = await octokit.graphql<RecentTagsResponse>(RECENT_TAGS_QUERY, {
      owner,
      name,
      first,
      ...(params.signal ? { request: { signal: params.signal } } : {}),
    });
    if (!data.repository) {
      throw new GitHubRepositoryNotFoundError(owner, name);
    }
    return (data.repository.refs?.nodes ?? [])
      .map(mapGraphqlTag)
      .filter((tag): tag is GitTag => tag !== null);
  } catch (error) {
    if (error instanceof GitHubRepositoryNotFoundError) {
      throw error;
    }
    rethrowTagError(error, owner, name);
  }
};

// ---------------------------------------------------------------------------
// REST: commits between two tags
// ---------------------------------------------------------------------------

/** First line of a commit or tag message, trimmed and capped at 200 characters. */
export const subjectOf = (message: string): string => {
  const subject = message.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  return subject.length > SUBJECT_MAX_LENGTH
    ? `${subject.slice(0, SUBJECT_MAX_LENGTH - 1)}…`
    : subject;
};

interface CompareResponseData {
  html_url: string;
  total_commits: number;
  commits: {
    sha: string;
    html_url: string;
    commit: { message: string };
    author: { login: string } | null;
  }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const parseCompareData = (raw: unknown): CompareResponseData => {
  if (
    !isRecord(raw) ||
    typeof raw.html_url !== "string" ||
    typeof raw.total_commits !== "number" ||
    !Array.isArray(raw.commits)
  ) {
    throw new Error("GitHub returned an unexpected compare payload.");
  }
  const commits: CompareResponseData["commits"] = [];
  for (const entry of raw.commits) {
    if (!isRecord(entry) || typeof entry.sha !== "string" || typeof entry.html_url !== "string") {
      continue;
    }
    const message =
      isRecord(entry.commit) && typeof entry.commit.message === "string"
        ? entry.commit.message
        : "";
    const author =
      isRecord(entry.author) && typeof entry.author.login === "string"
        ? { login: entry.author.login }
        : null;
    commits.push({ sha: entry.sha, html_url: entry.html_url, commit: { message }, author });
  }
  return { html_url: raw.html_url, total_commits: raw.total_commits, commits };
};

/** Commits in `base...head` (`GET /repos/{owner}/{repo}/compare/{basehead}`). */
export const compareCommits = async (params: {
  owner: string;
  name: string;
  base: string;
  head: string;
  accessToken?: string | null;
  octokit?: Octokit;
  signal?: AbortSignal;
}): Promise<CompareResult> => {
  const { owner, name, base, head } = params;
  const octokit = params.octokit ?? createOctokit({ accessToken: params.accessToken });
  try {
    const response = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
      owner,
      repo: name,
      basehead: `${base}...${head}`,
      per_page: COMPARE_PAGE_SIZE,
      ...(params.signal ? { request: { signal: params.signal } } : {}),
    });
    const data = parseCompareData(response.data);
    return {
      base,
      htmlUrl: data.html_url,
      totalCommits: data.total_commits,
      // GitHub lists them oldest first; changelogs read newest first.
      commits: data.commits.toReversed().map((c) => ({
        sha: c.sha,
        subject: subjectOf(c.commit.message),
        htmlUrl: c.html_url,
        authorLogin: c.author?.login ?? null,
      })),
    };
  } catch (error) {
    rethrowTagError(error, owner, name);
  }
};

// ---------------------------------------------------------------------------
// Pure mapping
// ---------------------------------------------------------------------------

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

const commitLine = (commit: {
  sha: string;
  subject: string;
  htmlUrl: string;
  authorLogin?: string | null;
}): string => {
  const author =
    commit.authorLogin !== undefined && commit.authorLogin !== null && commit.authorLogin !== ""
      ? ` — @${commit.authorLogin}`
      : "";
  return `- [\`${commit.sha.slice(0, 7)}\`](${commit.htmlUrl}) ${commit.subject || "(no message)"}${author}`;
};

/**
 * Markdown changelog of a tag: its annotation, the commits since the previous tag (newest first,
 * capped at {@link TAG_CHANGELOG_MAX_COMMITS}) and the comparison link. Without a previous tag
 * (or when the comparison failed), the tagged commit instead.
 */
export const buildTagChangelog = (tag: GitTag, compare: CompareResult | null): string => {
  const parts: string[] = [];
  if (tag.message !== null && tag.message !== "") {
    parts.push(tag.message);
  }

  if (compare) {
    const shown = compare.commits.slice(0, TAG_CHANGELOG_MAX_COMMITS);
    const lines = shown.map(commitLine);
    const hidden = compare.totalCommits - shown.length;
    if (hidden > 0) {
      lines.push(`- …and ${plural(hidden, "more commit")}`);
    }
    parts.push(
      `### Commits since \`${compare.base}\``,
      lines.length > 0 ? lines.join("\n") : "_No commits between these tags._",
      `[Compare \`${compare.base}...${tag.name}\` on GitHub](${compare.htmlUrl}) · ${plural(compare.totalCommits, "commit")}`,
    );
  } else {
    parts.push(
      "### Tagged commit",
      commitLine({ sha: tag.sha, subject: subjectOf(tag.commitMessage), htmlUrl: tag.commitUrl }),
    );
  }
  return parts.join("\n\n");
};

/** Maps a tag to the `Release` row shape. */
export const mapTag = (tag: GitTag, repoHtmlUrl: string, bodyMarkdown: string): MappedTag => {
  const semverType = classifySemver(tag.name, false);
  const subject = tag.message !== null && tag.message !== "" ? subjectOf(tag.message) : "";
  return {
    source: "TAG",
    githubReleaseId: null,
    tagSha: tag.sha,
    tagName: tag.name,
    title: subject || tag.name,
    bodyMarkdown,
    htmlUrl: `${trimTrailingChar(repoHtmlUrl, "/")}/releases/tag/${encodeURIComponent(tag.name)}`,
    isPrerelease: semverType === "PRERELEASE",
    isDraft: false,
    semverType,
    publishedAt: tag.taggerDate ?? tag.commitDate,
  };
};
