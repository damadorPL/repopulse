#!/usr/bin/env node
// Validates documentation links, heading anchors, AGENTS.md hygiene/budgets, and workspace coverage.
//   pnpm docs:check
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

const ROOT_AGENTS_MAX_LINES = 120;
const SUBPACKAGE_AGENTS_MAX_LINES = 60;
const DISALLOWED_AGENTS_HEADING_RE =
  /\b(?:project history|history summary|changelog|recent changes|completed (?:delivery|deliveries|initiatives|features|milestones))\b/iu;
const BACKTICK_COMMIT_HASH_RE = /`(?<hash>[0-9a-f]{7,40})`/gu;
const SLICE_LABEL_RE = /\bslice\s+0?\d+\b/iu;
const VERSION_DOCUMENTED_RE = /\bversion\s+documented\b/iu;
const SEMVER_LITERAL_RE = /\bv?\d+\.\d+\.\d+(?:\.\d+)?\b/u;

/**
 * Recursively collects markdown files matching `predicate` under `dir`.
 * @param {string} dir - Directory path to scan recursively.
 * @param {(relPath: string) => boolean} predicate - Filter predicate receiving a repo-relative POSIX path.
 * @returns {string[]} Matching repo-relative markdown paths.
 */
const walkMarkdown = (dir, predicate) => {
  if (!existsSync(dir)) {
    return [];
  }
  /** @type {string[]} */
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".next" ||
      entry.name === "dist" ||
      entry.name === ".turbo"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      results.push(...walkMarkdown(full, predicate));
    } else if (entry.isFile() && predicate(rel)) {
      results.push(rel);
    }
  }
  return results;
};

/**
 * Discovers all active markdown files whose relative links and anchors must remain valid.
 * @returns {string[]} Sorted list of active repo-relative markdown file paths.
 */
const discoverActiveMarkdownFiles = () => {
  const candidates = [
    "README.md",
    "AGENTS.md",
    "CHANGELOG.md",
    ...walkMarkdown(path.join(ROOT, "apps"), (rel) => /^apps\/[^/]+\/AGENTS\.md$/u.test(rel)),
    ...walkMarkdown(path.join(ROOT, "packages"), (rel) =>
      /^packages\/[^/]+\/AGENTS\.md$/u.test(rel),
    ),
    ...walkMarkdown(path.join(ROOT, "docs"), (rel) => rel.endsWith(".md")),
  ];
  return [...new Set(candidates)].filter((rel) => existsSync(path.join(ROOT, rel))).toSorted();
};

/**
 * Removes inline `<...>` HTML tag spans iteratively without regex sanitization.
 * @param {string} input - Raw markdown heading text.
 * @returns {string} Text with inline HTML tags removed.
 */
const stripInlineHtmlTags = (input) => {
  let text = input;
  for (;;) {
    const start = text.indexOf("<");
    if (start === -1) {
      break;
    }
    const end = text.indexOf(">", start + 1);
    if (end === -1) {
      break;
    }
    text = text.slice(0, start) + text.slice(end + 1);
  }
  return text;
};

/**
 * Converts a markdown heading into its GitHub-compatible anchor slug.
 * @param {string} rawHeading - Heading text without leading `#` markers.
 * @returns {string} GitHub anchor slug.
 */
const slugifyHeading = (rawHeading) => {
  const withoutLinks = rawHeading
    .replace(/\s+#+\s*$/u, "")
    .replaceAll(/\[(?<label>[^\]]*)\]\([^)]*\)/gu, "$<label>");
  const plain = stripInlineHtmlTags(withoutLinks).replaceAll(/[`*~]/gu, "").trim().toLowerCase();

  return plain.replaceAll(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-");
};

/**
 * Updates fenced code block state for a markdown line.
 * @param {string} line - Line to inspect for a fence delimiter.
 * @param {string | null} currentFence - Active fence character, or `null` if outside a fence.
 * @returns {{ matched: boolean, nextFence: string | null }} Whether a fence delimiter matched and the updated state.
 */
const updateFenceState = (line, currentFence) => {
  const fenceMatch = /^\s*(?<marker>`{3,}|~{3,})/u.exec(line);
  const marker = fenceMatch?.groups?.marker;
  if (!marker) {
    return { matched: false, nextFence: currentFence };
  }
  const [markerChar] = marker;
  if (!currentFence) {
    return { matched: true, nextFence: markerChar };
  }
  if (currentFence === markerChar) {
    return { matched: true, nextFence: null };
  }
  return { matched: true, nextFence: currentFence };
};

/**
 * Extracts GitHub heading anchor slugs for a markdown file (cached by absolute path).
 * @param {string} absFile - Absolute path to the markdown file.
 * @param {Map<string, Set<string>>} cache - Cache mapping file paths to heading slug sets.
 * @returns {Set<string>} Set of GitHub anchor slugs defined in the file.
 */
const getHeadingSlugs = (absFile, cache) => {
  const cached = cache.get(absFile);
  if (cached) {
    return cached;
  }

  const text = readFileSync(absFile, "utf-8");
  const lines = text.split(/\r?\n/u);
  /** @type {Set<string>} */
  const slugs = new Set();
  /** @type {Map<string, number>} */
  const counts = new Map();

  let fence = null;
  for (const line of lines) {
    const { matched, nextFence } = updateFenceState(line, fence);
    fence = nextFence;
    if (matched || fence) {
      continue;
    }

    const headingMatch = /^#{1,6}\s+(?<heading>.+)$/u.exec(line);
    const rawHeading = headingMatch?.groups?.heading;
    if (!rawHeading) {
      continue;
    }
    const base = slugifyHeading(rawHeading);
    if (!base) {
      continue;
    }
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }

  cache.set(absFile, slugs);
  return slugs;
};

/**
 * Strips fenced code blocks and inline code spans while preserving line numbers.
 * @param {string} text - Raw markdown document contents.
 * @returns {string} Markdown text with code blocks and inline code spans blanked out.
 */
const stripCodeFromMarkdown = (text) => {
  const lines = text.split(/\r?\n/u);
  let fence = null;
  const cleaned = lines.map((line) => {
    const { matched, nextFence } = updateFenceState(line, fence);
    fence = nextFence;
    if (matched || fence) {
      return "";
    }
    return line.replaceAll(/`[^`\n]*`/gu, "");
  });
  return cleaned.join("\n");
};

const EXTERNAL_LINK_PREFIXES = ["http://", "https://", "mailto:", "file://", "conversation://"];

/**
 * Validates a single markdown link target and optional heading anchor.
 * @param {{ rawTarget: string, relFile: string, absFile: string, dir: string, headingCache: Map<string, Set<string>> }} params - Link validation inputs.
 * @returns {{ counted: boolean, error: string | null }} Whether the link counted as a relative link and any error message.
 */
const validateMarkdownLinkTarget = ({ rawTarget, relFile, absFile, dir, headingCache }) => {
  if (!rawTarget || EXTERNAL_LINK_PREFIXES.some((prefix) => rawTarget.startsWith(prefix))) {
    return { counted: false, error: null };
  }

  const hashIndex = rawTarget.indexOf("#");
  const withoutAnchor = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
  const [beforeQuery = ""] = withoutAnchor.split("?");
  const rawPath = beforeQuery.trim();
  const anchor = hashIndex === -1 ? "" : rawTarget.slice(hashIndex + 1).trim();

  const targetAbs = rawPath ? path.resolve(dir, rawPath) : absFile;
  if (!existsSync(targetAbs)) {
    return { counted: true, error: `${relFile}: broken relative link -> ${rawTarget}` };
  }

  const st = statSync(targetAbs);
  if (!st.isFile() && !st.isDirectory()) {
    return { counted: true, error: `${relFile}: invalid link target -> ${rawTarget}` };
  }

  if (anchor) {
    if (!st.isFile() || !targetAbs.endsWith(".md")) {
      return {
        counted: true,
        error: `${relFile}: anchor link targets non-markdown path -> ${rawTarget}`,
      };
    }
    const slugs = getHeadingSlugs(targetAbs, headingCache);
    if (!slugs.has(anchor)) {
      return {
        counted: true,
        error: `${relFile}: broken heading anchor #${anchor} in -> ${rawTarget}`,
      };
    }
  }

  return { counted: true, error: null };
};

/**
 * Validates relative links and heading anchors across active markdown docs.
 * @param {string[]} files - Repo-relative markdown file paths to validate.
 * @returns {{ errors: string[], linkCount: number }} Collected link errors and total relative links checked.
 */
const checkMarkdownLinks = (files) => {
  /** @type {string[]} */
  const errors = [];
  /** @type {Map<string, Set<string>>} */
  const headingCache = new Map();
  let linkCount = 0;

  const linkRegex = /(?<!!)\[[^\]]*\]\((?<target>[^)]+)\)/gu;

  for (const relFile of files) {
    const absFile = path.join(ROOT, relFile);
    const dir = path.dirname(absFile);
    const stripped = stripCodeFromMarkdown(readFileSync(absFile, "utf-8"));

    for (const match of stripped.matchAll(linkRegex)) {
      const rawTarget = (match.groups?.target ?? "").trim();
      const result = validateMarkdownLinkTarget({ rawTarget, relFile, absFile, dir, headingCache });
      if (result.counted) {
        linkCount += 1;
      }
      if (result.error) {
        errors.push(result.error);
      }
    }
  }

  return { errors, linkCount };
};

/**
 * Validates a single non-fence line inside an AGENTS.md file.
 * @param {string} relPath - Repo-relative path to the AGENTS.md file.
 * @param {number} lineNumber - 1-based line number.
 * @param {string} line - Line contents.
 * @param {boolean} inFence - Whether the line is inside a fenced code block.
 * @returns {string[]} Validation errors found on the line.
 */
const checkAgentsLine = (relPath, lineNumber, line, inFence) => {
  /** @type {string[]} */
  const errors = [];

  const headingMatch = /^#{1,6}\s+(?<heading>.+)$/u.exec(line);
  const headingText = headingMatch?.groups?.heading;
  if (headingText && DISALLOWED_AGENTS_HEADING_RE.test(headingText)) {
    errors.push(
      `${relPath}:${lineNumber}: disallowed history/changelog heading ("${headingText.trim()}")`,
    );
  }

  for (const match of line.matchAll(BACKTICK_COMMIT_HASH_RE)) {
    const token = match.groups?.hash ?? "";
    if (/\d/u.test(token) && /[a-f]/u.test(token)) {
      errors.push(
        `${relPath}:${lineNumber}: git commit hash \`${token}\` is not allowed in AGENTS.md`,
      );
    }
  }

  if (!inFence) {
    if (SLICE_LABEL_RE.test(line)) {
      errors.push(`${relPath}:${lineNumber}: slice label is not allowed in AGENTS.md`);
    }
    if (VERSION_DOCUMENTED_RE.test(line)) {
      errors.push(
        `${relPath}:${lineNumber}: "Version documented" banner is not allowed in AGENTS.md`,
      );
    }
    if (SEMVER_LITERAL_RE.test(line)) {
      errors.push(
        `${relPath}:${lineNumber}: 3+ segment semver literal is not allowed in AGENTS.md`,
      );
    }
  }

  return errors;
};

/**
 * Checks line budget, Next.js marker integrity, and timeless hygiene for a single AGENTS.md file.
 * @param {string} relPath - Repo-relative path to the AGENTS.md file.
 * @returns {string[]} Validation errors found in the file.
 */
const checkAgentsFile = (relPath) => {
  /** @type {string[]} */
  const errors = [];
  const absPath = path.join(ROOT, relPath);
  const raw = readFileSync(absPath, "utf-8");
  const lines = raw.split(/\r?\n/u);
  if (lines.at(-1) === "") {
    lines.pop();
  }

  const maxLines = relPath === "AGENTS.md" ? ROOT_AGENTS_MAX_LINES : SUBPACKAGE_AGENTS_MAX_LINES;
  if (lines.length > maxLines) {
    errors.push(`${relPath}: ${lines.length} lines exceeds max ${maxLines} lines`);
  }

  if (
    relPath === "apps/web/AGENTS.md" &&
    (!raw.includes("<!-- BEGIN:nextjs-agent-rules -->") ||
      !raw.includes("<!-- END:nextjs-agent-rules -->"))
  ) {
    errors.push(
      "apps/web/AGENTS.md: missing Next.js <!-- BEGIN/END:nextjs-agent-rules --> marker block",
    );
  }

  let fence = null;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const { matched, nextFence } = updateFenceState(line, fence);
    fence = nextFence;
    if (!matched) {
      errors.push(...checkAgentsLine(relPath, idx + 1, line, fence !== null));
    }
  }

  return errors;
};

/**
 * Checks line budgets, timeless hygiene, and Next.js marker integrity across AGENTS.md files.
 * @returns {{ errors: string[], fileCount: number }} Collected errors and count of AGENTS.md files checked.
 */
const checkAgentsMdHygiene = () => {
  const candidates = [
    "AGENTS.md",
    ...walkMarkdown(path.join(ROOT, "apps"), (rel) => /^apps\/[^/]+\/AGENTS\.md$/u.test(rel)),
    ...walkMarkdown(path.join(ROOT, "packages"), (rel) =>
      /^packages\/[^/]+\/AGENTS\.md$/u.test(rel),
    ),
  ];
  const files = [...new Set(candidates)]
    .filter((rel) => existsSync(path.join(ROOT, rel)))
    .toSorted();
  const errors = files.flatMap((relPath) => checkAgentsFile(relPath));

  return { errors, fileCount: files.length };
};

/**
 * Ensures every code workspace (`apps/*` and `packages/*` containing `src/`) has an AGENTS.md,
 * a matching `docs/` guide, and links in both root `AGENTS.md` and `docs/README.md`.
 * @returns {{ errors: string[], workspaceCount: number }} Collected coverage errors and code workspace count.
 */
const checkWorkspaceCoverage = () => {
  /** @type {string[]} */
  const errors = [];
  /** @type {Array<{ kind: string, name: string }>} */
  const workspaces = [];

  for (const kind of ["apps", "packages"]) {
    const base = path.join(ROOT, kind);
    if (!existsSync(base)) {
      continue;
    }
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (existsSync(path.join(base, entry.name, "src"))) {
        workspaces.push({ kind, name: entry.name });
      }
    }
  }

  const rootAgents = readFileSync(path.join(ROOT, "AGENTS.md"), "utf-8");
  const docsIndex = readFileSync(path.join(ROOT, "docs/README.md"), "utf-8");

  for (const { kind, name } of workspaces) {
    const agentsRel = `${kind}/${name}/AGENTS.md`;
    const docRel = `docs/${kind}/${name}.md`;

    if (!existsSync(path.join(ROOT, agentsRel))) {
      errors.push(`missing workspace agent guide: ${agentsRel}`);
    }
    if (!existsSync(path.join(ROOT, docRel))) {
      errors.push(`missing workspace documentation: ${docRel}`);
    }
    if (!rootAgents.includes(`./${agentsRel}`)) {
      errors.push(`AGENTS.md: missing router link to ./${agentsRel}`);
    }
    if (!docsIndex.includes(`./${kind}/${name}.md`)) {
      errors.push(`docs/README.md: missing index link to ./${kind}/${name}.md`);
    }
  }

  return { errors, workspaceCount: workspaces.length };
};

/**
 * Ensures the obsolete top-level PRD/ directory is not reintroduced.
 * @returns {string[]} Error list (non-empty if a legacy PRD/ directory exists).
 */
const checkNoLegacyPrdDir = () => {
  for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.toLowerCase() === "prd") {
      return [
        "Legacy PRD/ directory must not exist; keep current repository documentation in docs/.",
      ];
    }
  }
  return [];
};

const main = () => {
  const files = discoverActiveMarkdownFiles();
  const linkCheck = checkMarkdownLinks(files);
  const agentsCheck = checkAgentsMdHygiene();
  const coverageCheck = checkWorkspaceCoverage();
  const prdErrors = checkNoLegacyPrdDir();

  const errors = [
    ...linkCheck.errors,
    ...agentsCheck.errors,
    ...coverageCheck.errors,
    ...prdErrors,
  ];
  if (errors.length > 0) {
    console.error(`docs:check failed with ${errors.length} error(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `docs:check passed (${files.length} files, ${linkCheck.linkCount} links, ${agentsCheck.fileCount} AGENTS.md, ${coverageCheck.workspaceCount} code workspaces).`,
  );
};

main();
