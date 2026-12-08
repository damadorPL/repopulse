const REPO_URL = "https://github.com/damadorPL/repopulse";

/** Returns the GitHub release URL for the current app version, or the releases index if unset. */
export const appReleaseUrl = (version = process.env.APP_VERSION): string =>
  version !== undefined && version.length > 0
    ? `${REPO_URL}/releases/tag/v${version}`
    : `${REPO_URL}/releases`;
