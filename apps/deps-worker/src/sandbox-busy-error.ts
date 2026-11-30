/** The sandbox runs one job at a time and answered 503 `BUSY`: retry the job later (BullMQ backoff). */
export class SandboxBusyError extends Error {
  constructor() {
    super("The lockfile sandbox is busy with another job.");
    this.name = "SandboxBusyError";
  }
}
