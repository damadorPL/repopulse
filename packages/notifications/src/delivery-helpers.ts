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

export const deliverEmailNotification = async (
  to: string,
  options: DispatchOptions,
  render: () => RenderedEmail,
): Promise<DispatchResult> => {
  const config = options.smtp ?? null;
  if (config === null) {
    throw new NotificationDeliveryError(SMTP_NOT_CONFIGURED_MESSAGE, { permanent: true });
  }
  const sendMail = options.sendMail ?? createSmtpSender(config);
  await sendMail({ from: config.from, to, ...render() });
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
