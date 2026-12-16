/** Dockerfile rewriter: updates `FROM` tags or `ARG` values via parsed spans. */
import { parseDockerfile } from "../manifests/dockerfile.js";
import type { ManifestEdit } from "./common.js";
import { rewriteParsedSpans } from "./span-edits.js";

export const rewriteDockerfile = (
  text: string,
  edits: readonly ManifestEdit[],
  path = "Dockerfile",
): string => {
  const parsed = parseDockerfile(text, path);
  return rewriteParsedSpans({ text, dependencies: parsed.dependencies, edits, path });
};
