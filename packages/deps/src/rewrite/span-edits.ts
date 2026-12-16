/** Shared span-based rewriter for Dockerfiles, Docker Compose, and GitHub Actions workflows. */
import type { ParsedDependency } from "../types.js";
import { applyReplacements, assertSafeSpec, ManifestRewriteError } from "./common.js";
import type { ManifestEdit, SpanReplacement } from "./common.js";

export const rewriteParsedSpans = (params: {
  text: string;
  dependencies: readonly ParsedDependency[];
  edits: readonly ManifestEdit[];
  path: string;
}): string => {
  const { text, dependencies, edits, path } = params;
  if (edits.length === 0) {
    return text;
  }

  const replacements: SpanReplacement[] = [];
  const seenSpans = new Set<number>();

  for (const edit of edits) {
    assertSafeSpec(edit.to, path, /[\r\n\s"'`\\#]/u);
    const matching = dependencies.filter(
      (dep) =>
        dep.name === edit.name.toLowerCase() && dep.kind === edit.kind && dep.group === edit.group,
    );
    if (matching.length === 0) {
      throw new ManifestRewriteError("NOT_FOUND", path, `dependency ${edit.name} not found`);
    }

    for (const dep of matching) {
      if (!dep.supported || dep.span === null) {
        throw new ManifestRewriteError(
          "NOT_REWRITABLE",
          path,
          `dependency ${edit.name} cannot be edited safely`,
        );
      }
      if (dep.declared !== edit.from) {
        throw new ManifestRewriteError(
          "STALE",
          path,
          `expected ${edit.name} to be "${edit.from}", found "${dep.declared}"`,
        );
      }
      // Two FROM lines referencing the same ARG share one span; only replace it once.
      if (!seenSpans.has(dep.span.start)) {
        seenSpans.add(dep.span.start);
        replacements.push({ span: dep.span, text: edit.to });
      }
    }
  }

  return applyReplacements(text, replacements, path);
};
