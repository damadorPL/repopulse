export interface GitHubProfileInput {
  id: string | number;
  login?: string | null | undefined;
  name?: string | null | undefined;
  email?: string | null | undefined;
  avatar_url?: string | null | undefined;
}

const nonEmptyString = (value: string | null | undefined): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export const mapGitHubProfileToUser = (profile: GitHubProfileInput) => {
  const githubId = String(profile.id);
  const githubLogin = nonEmptyString(profile.login) ?? null;
  return {
    githubId,
    githubLogin,
    name: nonEmptyString(profile.name) ?? githubLogin ?? "",
    email: profile.email ?? `${githubId}+${githubLogin ?? "user"}@users.noreply.github.com`,
    image: nonEmptyString(profile.avatar_url),
  };
};
