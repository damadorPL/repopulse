import { MAX_WATCHED_PATHS, parseWatchedPaths } from "@repopulse/github/watched-paths";

/**
 * Watched path helpers ("Files / folders" tracking) shared by Server Actions and client forms.
 * Parsing and matching come from `@repopulse/github/watched-paths` (browser-safe), so the form,
 * the action and the worker agree on what a valid path is.
 */

export {
  commitMatchesAnyPath,
  MAX_WATCHED_PATHS,
  normalizeWatchedPath,
} from "@repopulse/github/watched-paths";

export const WATCHED_PATHS_PLACEHOLDER = "CHANGELOG.md, packages/cli";

export type WatchedPathsValidation = { ok: true; paths: string[] } | { ok: false; message: string };

/**
 * Validates watched paths typed by the user (comma- or newline-separated) or sent by a form.
 * Returns the normalized paths, or a message saying what to fix.
 */
export const validateWatchedPaths = (input: string | readonly string[]): WatchedPathsValidation => {
  const { paths, invalid, tooMany } = parseWatchedPaths(input);
  const [firstInvalid] = invalid;
  if (firstInvalid !== undefined) {
    const shown = firstInvalid.length > 60 ? `${firstInvalid.slice(0, 59)}…` : firstInvalid;
    return {
      ok: false,
      message: `"${shown}" is not a valid path. Use a path relative to the repository root, like packages/cli.`,
    };
  }
  if (tooMany) {
    return { ok: false, message: `Watch at most ${MAX_WATCHED_PATHS} paths.` };
  }
  if (paths.length === 0) {
    return { ok: false, message: "Enter at least one file or folder path." };
  }
  return { ok: true, paths };
};
