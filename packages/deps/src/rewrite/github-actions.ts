/** GitHub Actions workflow rewriter: updates `uses: owner/repo@ref` tags via parsed spans. */
import { parseGitHubWorkflow } from "../manifests/github-actions.js";
import type { ManifestEdit } from "./common.js";
import { rewriteParsedSpans } from "./span-edits.js";

export const rewriteGitHubWorkflow = (
  text: string,
  edits: readonly ManifestEdit[],
  path = ".github/workflows/ci.yml",
): string => {
  const parsed = parseGitHubWorkflow(text, path);
  return rewriteParsedSpans({ text, dependencies: parsed.dependencies, edits, path });
};
