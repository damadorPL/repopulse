/** GitHub Actions workflow parser: extracts `uses: owner/repo@ref` entries with editable spans. */
import { isMap, isScalar, isSeq, parseDocument } from "yaml";

import type { ParsedDependency, TextSpan } from "../types.js";
import { isValidGitHubActionRef } from "../versions/github-actions.js";

export interface ParsedGitHubWorkflow {
  format: "github-actions";
  file: string;
  dependencies: ParsedDependency[];
  warnings: string[];
}

const USES_RE = /^(?<repo>[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[^@\s]+)?@(?<ref>\S+)$/u;

const scalarSpan = (
  text: string,
  range: [number, number, number] | null | undefined,
  value: string,
): TextSpan | null => {
  if (!range) {
    return null;
  }
  const [start, valueEnd] = range;
  const raw = text.slice(start, valueEnd);
  const idx = raw.indexOf(value);
  if (idx === -1) {
    return null;
  }
  return { start: start + idx, end: start + idx + value.length };
};

/** Parses `.github/workflows/*.yml` for `uses: owner/repo@ref` action references. */
export const parseGitHubWorkflow = (
  text: string,
  file = ".github/workflows/ci.yml",
): ParsedGitHubWorkflow => {
  const doc = parseDocument(text, { keepSourceTokens: true });
  const dependencies: ParsedDependency[] = [];
  const warnings: string[] = doc.errors.map((err) => `${file}: ${err.message}`);

  if (!isMap(doc.contents)) {
    return { format: "github-actions", file, dependencies, warnings };
  }

  const jobsNode = doc.contents.get("jobs", true);
  if (!isMap(jobsNode)) {
    return { format: "github-actions", file, dependencies, warnings };
  }

  const pushUses = (usesNode: unknown, group: string): void => {
    if (!isScalar(usesNode) || typeof usesNode.value !== "string") {
      return;
    }
    const rawUses = usesNode.value.trim();
    if (!rawUses || rawUses.startsWith("./") || rawUses.startsWith("docker://")) {
      return;
    }
    const match = USES_RE.exec(rawUses);
    if (!match?.groups?.repo || !match.groups.ref) {
      return;
    }
    const repo = match.groups.repo;
    const ref = match.groups.ref;
    const fullSpan = scalarSpan(text, usesNode.range, rawUses);
    const atOffset = rawUses.lastIndexOf("@");
    const supported = isValidGitHubActionRef(ref);
    const span =
      supported && fullSpan && atOffset !== -1
        ? {
            start: fullSpan.start + atOffset + 1,
            end: fullSpan.start + atOffset + 1 + ref.length,
          }
        : null;

    dependencies.push({
      name: repo.toLowerCase(),
      rawName: repo,
      kind: "PROD",
      group,
      declared: ref,
      rangeSyntax: "github-actions",
      span,
      supported,
      ...(!supported ? { unsupportedReason: `Non-version ref "${ref}"` } : {}),
      file,
    });
  };

  for (const jobPair of jobsNode.items) {
    if (!isScalar(jobPair.key) || !isMap(jobPair.value)) {
      continue;
    }
    const jobId = String(jobPair.key.value);
    pushUses(jobPair.value.get("uses", true), jobId);

    const stepsNode = jobPair.value.get("steps", true);
    if (!isSeq(stepsNode)) {
      continue;
    }
    for (const step of stepsNode.items) {
      if (!isMap(step)) {
        continue;
      }
      pushUses(step.get("uses", true), jobId);
    }
  }

  return { format: "github-actions", file, dependencies, warnings };
};
