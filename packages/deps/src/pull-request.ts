/**
 * Update pull request texts: branch name, commit message / title, Markdown body and the
 * `targets` strings stored on `DependencyPullRequest`. Commit messages and PR titles keep dependency names verbatim
 * (GitHub does not notify for `@scope/name` there); the PR body, which does render mentions, puts every name in a
 * code span and defuses `@` in free text.
 */
import { DEPS_BRANCH_PREFIX } from "./limits.js";
import { isValidGroupKey } from "./plan.js";
import type { DependencyEcosystem, SemverType } from "./types.js";

/** GitHub rejects PR bodies above 65,536 characters; keep a margin. */
export const PR_BODY_MAX_LENGTH = 60_000;

/** `repopulse/deps/<groupKey>`. Throws on an invalid key (`[a-z0-9-]` only). */
export const depsBranchName = (groupKey: string): string => {
  if (!isValidGroupKey(groupKey)) {
    throw new Error(`invalid group key ${JSON.stringify(groupKey)}`);
  }
  return `${DEPS_BRANCH_PREFIX}${groupKey}`;
};

/** Group key of a bot branch (`refs/heads/` prefix allowed), or `null`. */
export const groupKeyFromBranch = (branch: string): string | null => {
  const name = branch.replace(/^refs\/heads\//u, "");
  if (!name.startsWith(DEPS_BRANCH_PREFIX)) {
    return null;
  }
  const key = name.slice(DEPS_BRANCH_PREFIX.length);
  return isValidGroupKey(key) ? key : null;
};

/** Hidden marker at the end of the PR body: `<!-- repopulse:deps:<groupKey> -->`. */
export const depsPrMarker = (groupKey: string): string => `<!-- repopulse:deps:${groupKey} -->`;

/** Group key from a PR body's marker, or `null`. */
export const parseDepsPrMarker = (body: string | null | undefined): string | null => {
  const match = /<!-- repopulse:deps:(?<groupKey>[a-z0-9-]+) -->/u.exec(body ?? "");
  return match?.groups?.groupKey ?? null;
};

export interface PrUpdate {
  ecosystem: DependencyEcosystem;
  name: string;
  manifestPath: string;
  /** Current version (lockfile / pin / lower bound), or `null` when unknown. */
  fromVersion: string | null;
  toVersion: string;
  level: SemverType | null;
  releasedAt: Date | null;
  sourceRepoUrl: string | null;
}

/** `"manifestPath#name@version"`, stored in `DependencyPullRequest.targets`. */
export const formatTarget = (
  update: Pick<PrUpdate, "manifestPath" | "name" | "toVersion">,
): string => `${update.manifestPath}#${update.name}@${update.toVersion}`;

/** Inverse of {@link formatTarget} (scoped npm names keep their leading `@`). */
export const parseTarget = (
  target: string,
): { manifestPath: string; name: string; version: string } | null => {
  const hash = target.indexOf("#");
  if (hash <= 0) {
    return null;
  }
  const rest = target.slice(hash + 1);
  const at = rest.lastIndexOf("@");
  if (at <= 0) {
    return null;
  }
  return {
    manifestPath: target.slice(0, hash),
    name: rest.slice(0, at),
    version: rest.slice(at + 1),
  };
};

/** Sorted, unique targets of a group. */
export const buildTargets = (updates: readonly PrUpdate[]): string[] =>
  [...new Set(updates.map(formatTarget))].toSorted();

/** `"<blobSha>:<path>"` (or `":<path>"` when absent on the base branch), stored in `DependencyPullRequest.baseFiles`. */
export const formatBaseFile = (path: string, blobSha: string | null | undefined): string =>
  `${blobSha ?? ""}:${path}`;

/** Inverse of {@link formatBaseFile}; splits on the first `:` so paths may contain `@`, `#`, or `:`. */
export const parseBaseFile = (entry: string): { path: string; blobSha: string | null } | null => {
  const colon = entry.indexOf(":");
  if (colon < 0) {
    return null;
  }
  const path = entry.slice(colon + 1);
  if (path.length === 0) {
    return null;
  }
  const sha = entry.slice(0, colon);
  return { path, blobSha: sha.length > 0 ? sha : null };
};

/**
 * `true` when any recorded base file's blob SHA changed (or disappeared when the tree isn't truncated)
 * compared to the current default-branch tree snapshot.
 */
export const hasBaseFileDrift = (
  baseFiles: readonly string[],
  currentBlobShas: ReadonlyMap<string, string>,
  treeTruncated = false,
): boolean => {
  for (const entry of baseFiles) {
    const parsed = parseBaseFile(entry);
    if (!parsed) {
      continue;
    }
    const currentSha = currentBlobShas.get(parsed.path);
    if (currentSha === undefined) {
      if (!treeTruncated && parsed.blobSha !== null) {
        return true;
      }
      continue;
    }
    if (currentSha !== parsed.blobSha) {
      return true;
    }
  }
  return false;
};

/**
 * `"<prefix> update react to 19.3.0"` for one dependency name (one version), `"<prefix> update react"` for one
 * name at several versions, else `"<prefix> update 7 dependencies"`. Also the PR title.
 */
export const buildCommitMessage = (commitPrefix: string, updates: readonly PrUpdate[]): string => {
  const names = [...new Set(updates.map((update) => update.name))];
  let subject: string;
  if (names.length === 1) {
    const versions = [...new Set(updates.map((update) => update.toVersion))];
    subject = versions.length === 1 ? `update ${names[0]} to ${versions[0]}` : `update ${names[0]}`;
  } else {
    subject = `update ${names.length} dependencies`;
  }
  const prefix = commitPrefix.trim();
  return prefix ? `${prefix} ${subject}` : subject.charAt(0).toUpperCase() + subject.slice(1);
};

/** PR title = commit subject. */
export const buildPrTitle = (commitPrefix: string, updates: readonly PrUpdate[]): string =>
  buildCommitMessage(commitPrefix, updates);

/**
 * Inline code span that is safe for any content (GitHub never links mentions inside code), so dependency names
 * like `@types/node` stay verbatim in the PR body without becoming mentions. The fence is one backtick longer than
 * the longest backtick run in the value, and a value that starts or ends with a backtick is padded with one space on
 * both sides (CommonMark strips exactly that pair).
 */
export const markdownCodeSpan = (value: string): string => {
  const clean = value.replaceAll(/[\r\n|]/gu, " ");
  const longestRun = Math.max(0, ...(clean.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = clean.startsWith("`") || clean.endsWith("`") ? " " : "";
  return `${fence}${pad}${clean}${pad}${fence}`;
};

/** Escapes free text for a Markdown table cell / paragraph and defuses `@mentions` and `#refs`. */
export const escapeMarkdownText = (value: string): string =>
  value
    .replaceAll(/[\r\n]+/gu, " ")
    .replaceAll(/(?<char>[\\`*_[\]<>|])/gu, "\\$<char>")
    .replaceAll(/#(?<digit>\d)/gu, "#&#8203;$<digit>")
    .replaceAll("@", "@&#8203;");

const registryUrl = (update: PrUpdate): string => {
  switch (update.ecosystem) {
    case "NPM":
      return `https://www.npmjs.com/package/${update.name}/v/${encodeURIComponent(update.toVersion)}`;
    case "PYPI":
      return `https://pypi.org/project/${encodeURIComponent(update.name)}/${encodeURIComponent(update.toVersion)}/`;
    case "DOCKER": {
      if (update.name.startsWith("ghcr.io/")) {
        return `https://${update.name}`;
      }
      const slug = update.name.includes("/") ? update.name : `_/${update.name}`;
      return `https://hub.docker.com/r/${slug}/tags`;
    }
    case "GITHUB_ACTIONS":
      return `https://github.com/${update.name}/releases/tag/${encodeURIComponent(update.toVersion)}`;
  }
};

const registryLabel = (ecosystem: PrUpdate["ecosystem"]): string => {
  switch (ecosystem) {
    case "NPM":
      return "npm";
    case "PYPI":
      return "PyPI";
    case "DOCKER":
      return "Docker";
    case "GITHUB_ACTIONS":
      return "GitHub";
  }
};

const changelogCell = (update: PrUpdate): string => {
  const links: string[] = [];
  if (
    update.sourceRepoUrl !== null &&
    update.sourceRepoUrl !== "" &&
    /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u.test(update.sourceRepoUrl)
  ) {
    links.push(`[releases](${update.sourceRepoUrl}/releases)`);
  }
  links.push(`[${registryLabel(update.ecosystem)}](${registryUrl(update)})`);
  return links.join(" · ");
};

const dateCell = (date: Date | null): string =>
  date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : "—";

export interface SkippedUpdate {
  name: string;
  manifestPath: string;
  /** Short, user-safe reason ("2.0.0 is younger than 3 days"). */
  reason: string;
}

export interface PrBodyInput {
  groupKey: string;
  updates: readonly PrUpdate[];
  /** Updates of this group left out of the PR (shown as notes). */
  skipped?: readonly SkippedUpdate[];
  /** Project page in RepoPulse (settings link in the footer; omitted on public repositories). */
  projectUrl?: string | null;
}

const compareStrings = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
};

/**
 * Markdown body: a table (dependency, manifest, from → to, level, released, changelog), notes for skipped
 * updates, the footer ("Opened by RepoPulse", plus "· settings: <project URL>" when {@link PrBodyInput.projectUrl} is
 * provided) and the hidden marker. Never longer than {@link PR_BODY_MAX_LENGTH}: extra rows are summarized.
 */
export const buildPrBody = (input: PrBodyInput): string => {
  const header = [
    `This pull request updates ${input.updates.length === 1 ? "1 dependency" : `${input.updates.length} dependencies`}.`,
    "",
    "| Dependency | Manifest | Version | Level | Released | Changelog |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  const sorted = input.updates.toSorted(
    (a, b) => compareStrings(a.name, b.name) || compareStrings(a.manifestPath, b.manifestPath),
  );
  const rows = sorted.map(
    (update) =>
      `| ${markdownCodeSpan(update.name)} | ${markdownCodeSpan(update.manifestPath)} | ${update.fromVersion !== null && update.fromVersion !== "" ? markdownCodeSpan(update.fromVersion) : "—"} → ${markdownCodeSpan(update.toVersion)} | ${update.level ? update.level.toLowerCase() : "—"} | ${dateCell(update.releasedAt)} | ${changelogCell(update)} |`,
  );
  const notes: string[] = [];
  if (input.skipped && input.skipped.length > 0) {
    notes.push("", "**Not included:**", "");
    for (const skipped of input.skipped) {
      notes.push(
        `- ${markdownCodeSpan(skipped.name)} in ${markdownCodeSpan(skipped.manifestPath)}: ${escapeMarkdownText(skipped.reason)}`,
      );
    }
  }
  const projectUrl = input.projectUrl?.trim() ?? "";
  const attribution =
    projectUrl === "" ? "Opened by RepoPulse" : `Opened by RepoPulse · settings: ${projectUrl}`;
  const footer = ["", "---", attribution, "", depsPrMarker(input.groupKey)];
  const budget = PR_BODY_MAX_LENGTH - [...header, ...footer].join("\n").length - 200;
  const kept: string[] = [];
  let used = 0;
  for (const row of rows) {
    if (used + row.length + 1 > budget) {
      break;
    }
    kept.push(row);
    used += row.length + 1;
  }
  if (kept.length < rows.length) {
    kept.push(`| …and ${rows.length - kept.length} more | | | | | |`);
  }
  let noteLines = notes;
  const remaining = budget - used;
  if (notes.join("\n").length > remaining) {
    noteLines = [
      "",
      `**Not included:** ${input.skipped?.length ?? 0} updates (see the project page).`,
    ];
  }
  return [...header, ...kept, ...noteLines, ...footer].join("\n");
};
