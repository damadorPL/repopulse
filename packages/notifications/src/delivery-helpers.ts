import { CHANNEL_INFO, channelLabel, isDeliverableChannel } from "./channels.js";
import type { DeliverableChannel } from "./channels.js";
import type { DispatchOptions, DispatchResult } from "./dispatcher.js";
import { NotificationDeliveryError } from "./errors.js";
import { createSmtpSender } from "./formatters/email.js";
import type { RenderedEmail } from "./formatters/email.js";
import type { PreparedRequest } from "./formatters/ntfy-gotify.js";
import { DEFAULT_TIMEOUT_MS, postWebhook } from "./http.js";
import { internalHostsPolicyFromEnv } from "./ssrf-guard.js";
import type { NotificationChannel } from "./types.js";

export type WebhookChannel = Exclude<DeliverableChannel, "EMAIL_INSTANT">;

export const SMTP_NOT_CONFIGURED_MESSAGE =
  "Email is not set up on this RepoPulse instance. The super admin can configure SMTP in Admin → Email.";

export const jsonRequest = (url: string, payload: unknown): PreparedRequest => ({
  url: new URL(url),
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload),
});

export const assertDeliverableChannel = (channel: NotificationChannel): DeliverableChannel => {
  if (!isDeliverableChannel(channel)) {
    throw new NotificationDeliveryError(
      `${channelLabel(channel)} rules are not delivered by the notification dispatcher.`,
      { permanent: true },
    );
  }
  return channel;
};

export const requireWebhookUrl = (
  channel: WebhookChannel,
  destinationUrl: string | null,
): string => {
  const url = destinationUrl?.trim();
  if (url === undefined || url === "") {
    throw new NotificationDeliveryError(
      `This ${CHANNEL_INFO[channel].label} rule has no ${CHANNEL_INFO[channel].destinationLabel}.`,
      { permanent: true },
    );
  }
  return url;
};

export const buildPreparedWebhookRequest = (
  channel: WebhookChannel,
  build: (webhookChannel: WebhookChannel) => PreparedRequest,
): PreparedRequest => {
  try {
    return build(channel);
  } catch (error) {
    if (error instanceof NotificationDeliveryError) {
      throw error;
    }
    throw new NotificationDeliveryError("The destination URL is not valid.", {
      permanent: true,
      cause: error,
    });
  }
};

const buildDeterministicMessageId = (
  idempotencyKey: string | undefined,
  appBaseUrl?: string,
): string | undefined => {
  const trimmed = idempotencyKey?.trim();
  if (trimmed === undefined || trimmed === "") {
    return undefined;
  }
  const safeLocal = trimmed.replaceAll(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128);
  if (safeLocal.length === 0) {
    return undefined;
  }
  let host = "repopulse.local";
  if (appBaseUrl !== undefined && appBaseUrl !== "") {
    try {
      const parsed = new URL(appBaseUrl);
      if (parsed.hostname.length > 0) {
        host = parsed.hostname;
      }
    } catch {
      // Fallback to repopulse.local when appBaseUrl is malformed.
    }
  }
  return `<${safeLocal}@${host}>`;
};

export const applyCustomWebhookIdempotencyHeaders = (
  request: PreparedRequest,
  idempotencyKey: string | undefined,
): PreparedRequest => {
  const trimmed = idempotencyKey?.trim();
  if (trimmed !== undefined && trimmed !== "") {
    request.headers["Idempotency-Key"] = trimmed;
    request.headers["X-RepoPulse-Delivery"] = trimmed;
  }
  return request;
};

export const deliverEmailNotification = async (
  to: string,
  options: DispatchOptions,
  render: () => RenderedEmail,
  appBaseUrl?: string,
): Promise<DispatchResult> => {
  const config = options.smtp ?? null;
  if (config === null) {
    throw new NotificationDeliveryError(SMTP_NOT_CONFIGURED_MESSAGE, { permanent: true });
  }
  const sendMail = options.sendMail ?? createSmtpSender(config);
  const messageId = buildDeterministicMessageId(options.idempotencyKey, appBaseUrl);
  await sendMail({
    from: config.from,
    to,
    ...render(),
    ...(messageId === undefined ? {} : { messageId }),
  });
  return { channel: "EMAIL_INSTANT", destination: to };
};

export const deliverWebhookNotification = async (
  channel: WebhookChannel,
  destination: string,
  request: PreparedRequest,
  env: Record<string, string | undefined>,
  options: DispatchOptions,
): Promise<DispatchResult> => {
  const send = options.sendWebhook ?? postWebhook;
  const response = await send(
    { ...request, service: CHANNEL_INFO[channel].label, destination },
    {
      policy: options.policy ?? internalHostsPolicyFromEnv(env),
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.resolveAll === undefined ? {} : { resolveAll: options.resolveAll }),
    },
  );
  return { channel, destination, status: response.status };
};
