/** Signed in, but not allowed: instance settings are for the super admin only. */
export class ForbiddenError extends Error {
  constructor(message = "Only the super admin can change instance settings.") {
    super(message);
    this.name = "ForbiddenError";
  }
}
