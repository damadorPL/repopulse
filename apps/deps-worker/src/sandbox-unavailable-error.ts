/** Unreachable, timed out, or answered something that is not the contract. Transient: retried. */
export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}
