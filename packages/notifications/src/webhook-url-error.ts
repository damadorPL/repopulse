import { NotificationDeliveryError } from "./errors.js";

/** The destination URL is malformed or points at a blocked (private, loopback, metadata) address. */
export class WebhookUrlError extends NotificationDeliveryError {
  constructor(message: string, cause?: unknown) {
    super(message, { permanent: true, cause });
    this.name = "WebhookUrlError";
  }
}
