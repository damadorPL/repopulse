/** Rate limit exceeded error returned by GitHub REST or GraphQL APIs. */
export class GitHubRateLimitError extends Error {
  readonly resetAt: Date | null;

  constructor(resetAt: Date | null) {
    super(
      resetAt
        ? `GitHub API rate limit exceeded. Try again after ${resetAt.toISOString()}.`
        : "GitHub API rate limit exceeded.",
    );
    this.name = "GitHubRateLimitError";
    this.resetAt = resetAt;
  }
}
