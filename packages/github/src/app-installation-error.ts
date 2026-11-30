/** The installation is gone, suspended, or doesn't cover the repository / permissions requested. */
export class GitHubAppInstallationError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubAppInstallationError";
    this.status = status;
  }
}
