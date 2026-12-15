import { decryptToken, GITHUB_APP_SELECT, prisma } from "@repopulse/db";

import { githubAppPublicUrl, githubAppSettingsUrl } from "@/lib/github-app";

/**
 * What Admin → GitHub App (and the Dependencies pages) may know about a configured GitHub App.
 * Never contains the private key or the webhook secret: only whether they are saved.
 */
export interface GitHubAppView {
  id: string;
  appId: number;
  slug: string;
  clientId: string | null;
  owner: string | null;
  /** `false` when the saved key can't be decrypted (`TOKEN_ENCRYPTION_KEY` changed): re-enter it. */
  keyReadable: boolean;
  webhookSecretSaved: boolean;
  /** `https://github.com/apps/<slug>`: the public page, where users install the App. */
  publicUrl: string;
  /** The App's settings page on GitHub. */
  settingsUrl: string;
}

const canDecrypt = (value: string): boolean => {
  try {
    decryptToken(value);
    return true;
  } catch {
    return false;
  }
};

const isNonEmpty = (value: string | null | undefined): value is string =>
  value !== null && value !== undefined && value !== "";

const isOwnedByOrganization = (owner: string | null, viewerLogin?: string | null): boolean => {
  if (owner === null) {
    return false;
  }
  return !isNonEmpty(viewerLogin) || owner.toLowerCase() !== viewerLogin.toLowerCase();
};

const toGitHubAppView = (
  row: {
    id: string;
    appId: number;
    slug: string;
    clientId: string | null;
    owner: string | null;
    privateKeyEncrypted: string;
    webhookSecretEncrypted: string | null;
  },
  viewerLogin?: string | null,
): GitHubAppView => {
  const ownedByOrganization = isOwnedByOrganization(row.owner, viewerLogin);
  return {
    id: row.id,
    appId: row.appId,
    slug: row.slug,
    clientId: row.clientId,
    owner: row.owner,
    keyReadable: isNonEmpty(row.privateKeyEncrypted) && canDecrypt(row.privateKeyEncrypted),
    webhookSecretSaved: isNonEmpty(row.webhookSecretEncrypted),
    publicUrl: githubAppPublicUrl(row.slug),
    settingsUrl: githubAppSettingsUrl(row.slug, row.owner, ownedByOrganization),
  };
};

/**
 * Lists all configured GitHub Apps ordered by creation time.
 * @param viewerLogin the signed-in super admin's GitHub login: an App owned by someone else is assumed
 *   to belong to an organization, whose settings live under `/organizations/<owner>/settings/apps`.
 */
export const listGitHubAppViews = async (viewerLogin?: string | null): Promise<GitHubAppView[]> => {
  const rows = await prisma.gitHubApp.findMany({
    select: GITHUB_APP_SELECT,
    orderBy: [{ createdAt: "asc" }, { appId: "asc" }],
  });
  return rows.map((row) => toGitHubAppView(row, viewerLogin));
};

/** Reads one GitHub App view by its GitHub `appId`, or `null` when not found. */
export const getGitHubAppViewByAppId = async (
  appId: number,
  viewerLogin?: string | null,
): Promise<GitHubAppView | null> => {
  const row = await prisma.gitHubApp.findUnique({
    where: { appId },
    select: GITHUB_APP_SELECT,
  });
  return row ? toGitHubAppView(row, viewerLogin) : null;
};

/** Cheap check (no decryption) for banners and disabled buttons: at least one App is configured. */
export const isGitHubAppConfigured = async (): Promise<boolean> =>
  (await prisma.gitHubApp.count()) > 0;
