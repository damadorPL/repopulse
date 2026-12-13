/** The sandbox runs one job at a time and answered 503 `BUSY`: retry the job later without burning an attempt. */
export class SandboxBusyError extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds = 10) {
    super("The lockfile sandbox is busy with another job.");
    this.name = "SandboxBusyError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
