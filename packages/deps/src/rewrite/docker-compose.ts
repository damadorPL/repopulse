/** Docker Compose rewriter: updates `services.<name>.image` tags via parsed spans. */
import { parseDockerCompose } from "../manifests/docker-compose.js";
import type { ManifestEdit } from "./common.js";
import { rewriteParsedSpans } from "./span-edits.js";

export const rewriteDockerCompose = (
  text: string,
  edits: readonly ManifestEdit[],
  path = "docker-compose.yml",
): string => {
  const parsed = parseDockerCompose(text, path);
  return rewriteParsedSpans({ text, dependencies: parsed.dependencies, edits, path });
};
