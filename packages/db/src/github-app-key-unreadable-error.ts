/** The stored App key or webhook secret can't be decrypted, usually because `TOKEN_ENCRYPTION_KEY` changed. */
export class GitHubAppKeyUnreadableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      "The saved GitHub App key can't be decrypted (was TOKEN_ENCRYPTION_KEY changed?). The super admin can re-enter it in Admin → GitHub App.",
      options,
    );
    this.name = "GitHubAppKeyUnreadableError";
  }
}
