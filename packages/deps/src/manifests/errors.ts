/** Thrown when a manifest cannot be parsed. The worker records `message` as a manifest warning. */
export class ManifestParseError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "ManifestParseError";
    this.path = path;
  }
}

export const isManifestParseError = (error: unknown): error is ManifestParseError =>
  error instanceof ManifestParseError;
