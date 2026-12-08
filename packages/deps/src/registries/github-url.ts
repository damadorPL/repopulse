/**
 * Normalizes repository URLs from registry metadata to `https://github.com/<owner>/<repo>`, or `null` when the
 * URL is not a GitHub repository. Accepts `git+https://…git`, `git://`, `git@github.com:o/r.git`, `github:o/r`,
 * npm shorthand `o/r`, deep links (`/tree/main/packages/x`).
 */
export const toGitHubRepoUrl = (raw: unknown): string | null => {
  if (typeof raw !== "string") {
    return null;
  }
  let value = raw.trim();
  if (value === "") {
    return null;
  }
  const shorthand =
    /^(?:github:)?(?<owner>[A-Za-z0-9-]+)\/(?<repo>[A-Za-z0-9._-]+?)(?:\.git)?$/u.exec(value);
  if (shorthand?.groups) {
    return `https://github.com/${shorthand.groups.owner}/${shorthand.groups.repo}`;
  }
  value = value
    .replace(/^git\+/u, "")
    .replace(/^git@github\.com:/iu, "https://github.com/")
    .replace(/^git:\/\//u, "https://");
  value = value.replace(/^ssh:\/\/git@github\.com\//iu, "https://github.com/");
  const match =
    /^https?:\/\/(?:www\.)?github\.com\/(?<owner>[A-Za-z0-9-]+)\/(?<repo>[A-Za-z0-9._-]+?)(?:\.git)?(?:[/#?].*)?$/iu.exec(
      value,
    );
  if (!match?.groups) {
    return null;
  }
  const { owner = "", repo = "" } = match.groups;
  if (repo === "" || repo === "." || repo === "..") {
    return null;
  }
  return `https://github.com/${owner}/${repo}`;
};
