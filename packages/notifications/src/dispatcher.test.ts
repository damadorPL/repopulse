import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildTestRelease,
  dispatchNotification,
  releaseReaderUrl,
  resolveAppBaseUrl,
} from "./dispatcher.js";
import type { NotificationDeliveryError } from "./errors.js";
import { describeResponseBody, postWebhook } from "./http.js";
import type { WebhookSender } from "./http.js";
import type { ResolveAll } from "./ssrf-guard.js";
import type { DispatchInput, NotificationChannel } from "./types.js";
import { WebhookUrlError } from "./webhook-url-error.js";

const getCall = <T extends unknown[]>(mock: { mock: { calls: T[] } }, index = 0): T => {
  const call = mock.mock.calls[index];
  if (call === undefined) {
    throw new Error(`Expected mock call at index ${index}`);
  }
  return call;
};

const input = (channel: NotificationChannel, destinationUrl: string | null): DispatchInput => ({
  rule: {
    id: "rule1",
    channel,
    destinationUrl,
    onlyMajorReleases: true,
    tag: { name: "Critical", colorHex: "#EF4444" },
  },
  release: {
    id: "rel1",
    tagName: "v2.0.0",
    title: "v2.0.0",
    bodyMarkdown: "Big one",
    htmlUrl: "https://github.com/acme/widget/releases/tag/v2.0.0",
    semverType: "MAJOR",
    isPrerelease: false,
    publishedAt: new Date("2026-10-30T12:00:00Z"),
  },
  repository: { fullName: "acme/widget", htmlUrl: "https://github.com/acme/widget" },
  user: { id: "u1", email: "dev@example.com" },
});

const publicDns: ResolveAll = async () => [{ address: "93.184.216.34", family: 4 }];

describe(dispatchNotification, () => {
  it.each([
    ["DISCORD_WEBHOOK", "https://discord.com/api/webhooks/1/token", "application/json"],
    ["SLACK_WEBHOOK", "https://hooks.slack.com/services/T/B/X", "application/json"],
    ["NTFY_WEBHOOK", "https://ntfy.sh/alerts", "text/markdown; charset=utf-8"],
    ["GOTIFY_WEBHOOK", "https://gotify.example.com/message?token=abc", "application/json"],
    ["CUSTOM_WEBHOOK", "https://example.com/hook", "application/json"],
  ] as const)("routes %s through the webhook sender", async (channel, url, contentType) => {
    const sendWebhook = vi.fn<WebhookSender>(async () => ({ status: 204, body: "" }));
    const result = await dispatchNotification(input(channel, url), {
      env: {},
      appBaseUrl: "https://pulse.example.com",
      sendWebhook,
    });
    expect(result.status).toBe(204);
    expect(result.destination).not.toContain("token=abc");
    const [request, options] = getCall(sendWebhook);
    expect(request.headers["Content-Type"]).toBe(contentType);
    expect(JSON.stringify(request)).toContain("acme/widget");
    expect(options.policy).toStrictEqual({ mode: "none" });
  });

  it("sends email to the rule's address, or the user's email by default", async () => {
    const sendMail = vi.fn(async () => {});
    const smtp = {
      host: "smtp.example.com",
      port: 587,
      secure: false,
      user: undefined,
      pass: undefined,
      from: "Releases <r@example.com>",
    };
    await dispatchNotification(input("EMAIL_INSTANT", null), { env: {}, smtp, sendMail });
    await dispatchNotification(input("EMAIL_INSTANT", "team@example.com"), {
      env: {},
      smtp,
      sendMail,
    });
    const sent = sendMail.mock.calls.map(
      (call) => (call as unknown as [{ to: string; from: string }])[0],
    );
    expect(sent.map((m) => m.to)).toStrictEqual(["dev@example.com", "team@example.com"]);
    expect(sent.every((m) => m.from === "Releases <r@example.com>")).toBeTruthy();
  });

  it("emits Idempotency-Key / X-RepoPulse-Delivery on custom webhooks and deterministic Message-ID on email", async () => {
    const sendWebhook = vi.fn<WebhookSender>(async () => ({ status: 204, body: "" }));
    await dispatchNotification(input("CUSTOM_WEBHOOK", "https://example.com/hook"), {
      env: {},
      appBaseUrl: "https://pulse.example.com",
      idempotencyKey: "notify-rule1-rel1",
      sendWebhook,
    });
    const [request] = getCall(sendWebhook);
    expect(request.headers["Idempotency-Key"]).toBe("notify-rule1-rel1");
    expect(request.headers["X-RepoPulse-Delivery"]).toBe("notify-rule1-rel1");

    const sendMail = vi.fn(async () => {});
    const smtp = {
      host: "smtp.example.com",
      port: 587,
      secure: false,
      user: undefined,
      pass: undefined,
      from: "Releases <r@example.com>",
    };
    await dispatchNotification(input("EMAIL_INSTANT", null), {
      env: {},
      appBaseUrl: "https://pulse.example.com",
      idempotencyKey: "notify-rule1-rel1",
      smtp,
      sendMail,
    });
    const [email] = sendMail.mock.calls[0] as unknown as [{ messageId?: string }];
    expect(email.messageId).toBe("<notify-rule1-rel1@pulse.example.com>");
  });

  it("fails permanently when SMTP is not configured or the channel is not deliverable", async () => {
    await expect(
      dispatchNotification(input("EMAIL_INSTANT", null), { env: {} }),
    ).rejects.toMatchObject({
      permanent: true,
    });
    // SMTP_* env vars are no longer read: email is set up in the UI only.
    await expect(
      dispatchNotification(input("EMAIL_INSTANT", null), {
        env: { SMTP_HOST: "smtp.example.com" },
        smtp: null,
      }),
    ).rejects.toMatchObject({ permanent: true, message: expect.stringContaining("Admin → Email") });
    await expect(dispatchNotification(input("IN_APP", null), { env: {} })).rejects.toMatchObject({
      permanent: true,
    });
    await expect(
      dispatchNotification(input("DISCORD_WEBHOOK", null), { env: {} }),
    ).rejects.toMatchObject({
      permanent: true,
    });
  });

  it("blocks a private destination before sending anything (real transport)", async () => {
    const error = await dispatchNotification(input("CUSTOM_WEBHOOK", "http://127.0.0.1:9/hook"), {
      env: {},
    }).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(WebhookUrlError);
    expect((error as WebhookUrlError).permanent).toBeTruthy();
  });

  it("builds links from APP_BASE_URL / AUTH_URL", () => {
    expect(resolveAppBaseUrl({ APP_BASE_URL: "pulse.example.com/" })).toBe(
      "https://pulse.example.com",
    );
    expect(resolveAppBaseUrl({ AUTH_URL: "http://localhost:3000" })).toBe("http://localhost:3000");
    expect(releaseReaderUrl("https://p.example", "abc")).toBe("https://p.example/?release=abc");
  });

  it("buildTestRelease is a major v1.0.0 test release", () => {
    const { release } = buildTestRelease();
    expect(release).toMatchObject({
      tagName: "v1.0.0",
      title: "v1.0.0 - RepoPulse Test Release",
      semverType: "MAJOR",
    });
  });
});

describe("postWebhook against a local server", () => {
  let server: http.Server;
  let base: string;
  const received: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const allowAll = { mode: "all" } as const;
  const localDns: ResolveAll = async () => [{ address: "127.0.0.1", family: 4 }];

  const lastReceived = () => {
    const item = received.at(-1);
    if (item === undefined) {
      throw new Error("Expected at least one received request");
    }
    return item;
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        received.push({ url: req.url ?? "", headers: req.headers, body });
        if (req.url === "/ok") {
          res.writeHead(204).end();
          return;
        }
        if (req.url === "/gone") {
          res
            .writeHead(404, { "content-type": "application/json" })
            .end('{"message":"Unknown Webhook","code":10015}');
          return;
        }
        if (req.url === "/bad") {
          res.writeHead(400).end("bad request");
          return;
        }
        if (req.url === "/status-408") {
          res.writeHead(408).end("timeout");
          return;
        }
        if (req.url === "/status-425") {
          res.writeHead(425).end("too early");
          return;
        }
        if (req.url === "/status-429") {
          res.writeHead(429).end("rate limited");
          return;
        }
        if (req.url === "/huge") {
          res.writeHead(200).end("x".repeat(32 * 1024));
          return;
        }
        if (req.url === "/huge-chunked") {
          res.writeHead(200);
          for (let i = 0; i < 6; i += 1) {
            res.write("y".repeat(6 * 1024));
          }
          res.end();
          return;
        }
        if (req.url === "/busy") {
          res.writeHead(503).end("try later");
          return;
        }
        if (req.url === "/moved") {
          res.writeHead(302, { location: "http://169.254.169.254/" }).end();
          return;
        }
        if (req.url === "/slow") {
          setTimeout(() => {
            res.writeHead(200).end();
          }, 2000);
          return;
        }
        res.writeHead(200).end("ok");
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://hooks.test:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await once(server, "close");
  });

  const send = async (path: string, options: { timeoutMs?: number } = {}) =>
    await postWebhook(
      {
        url: new URL(`${base}${path}`),
        headers: { "Content-Type": "application/json" },
        body: '{"hello":"world"}',
        service: "Test",
        destination: "hooks.test",
      },
      { policy: allowAll, resolveAll: localDns, ...options },
    );

  it("delivers the body and headers", async () => {
    await expect(send("/ok")).resolves.toMatchObject({ status: 204 });
    const last = lastReceived();
    expect(last.body).toBe('{"hello":"world"}');
    expect(last.headers["user-agent"]).toMatch(/^RepoPulse/u);
    expect(last.headers["content-type"]).toBe("application/json");
  });

  it("turns credentials in the URL into a Basic Authorization header unless Authorization is already set", async () => {
    await postWebhook(
      {
        url: new URL(`${base.replace("http://", "http://alice:s%40cret@")}/ok`),
        headers: {},
        body: "x",
        service: "Test",
        destination: "hooks.test",
      },
      { policy: allowAll, resolveAll: localDns },
    );
    expect(lastReceived().headers.authorization).toBe(
      `Basic ${Buffer.from("alice:s@cret").toString("base64")}`,
    );

    await postWebhook(
      {
        url: new URL(`${base.replace("http://", "http://alice:s%40cret@")}/ok`),
        headers: { Authorization: "Bearer custom-token" },
        body: "x",
        service: "Test",
        destination: "hooks.test",
      },
      { policy: allowAll, resolveAll: localDns },
    );
    expect(lastReceived().headers.authorization).toBe("Bearer custom-token");
  });

  it("classifies 4xx responses as permanent and includes the JSON error detail", async () => {
    const gone = (await send("/gone").catch(
      (error: unknown) => error,
    )) as NotificationDeliveryError;
    expect(gone).toMatchObject({ permanent: true, status: 404 });
    expect(gone.message).toBe("Test rejected the notification: HTTP 404 (Unknown Webhook).");
    await expect(send("/bad")).rejects.toMatchObject({ permanent: true, status: 400 });
  });

  it("caps response bodies at 16 KiB for single and chunked responses", async () => {
    const huge = await send("/huge");
    expect(huge.body).toHaveLength(16 * 1024);

    const hugeChunked = await send("/huge-chunked");
    expect(hugeChunked.body).toHaveLength(16 * 1024);
  });

  it("classifies 408/425/429/5xx as transient and 302 redirects as permanent", async () => {
    await expect(send("/status-408")).rejects.toMatchObject({ permanent: false, status: 408 });
    await expect(send("/status-425")).rejects.toMatchObject({ permanent: false, status: 425 });
    await expect(send("/status-429")).rejects.toMatchObject({ permanent: false, status: 429 });
    await expect(send("/busy")).rejects.toMatchObject({ permanent: false, status: 503 });
    await expect(send("/moved")).rejects.toMatchObject({ permanent: true, status: 302 });
  });

  it("classifies timeouts and aborted signals as transient", async () => {
    const slow = (await send("/slow", { timeoutMs: 200 }).catch(
      (error: unknown) => error,
    )) as NotificationDeliveryError;
    expect(slow).toMatchObject({ permanent: false });
    expect(slow.message).toMatch(/timed out/u);

    const controller = new AbortController();
    controller.abort();
    await expect(
      postWebhook(
        {
          url: new URL(`${base}/ok`),
          headers: {},
          body: "x",
          service: "Test",
          destination: "hooks.test",
        },
        { policy: allowAll, resolveAll: localDns, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ permanent: false });
  });

  it("classifies ECONNREFUSED as transient", async () => {
    const closedServer = http.createServer();
    closedServer.listen(0, "127.0.0.1");
    await once(closedServer, "listening");
    const closedPort = (closedServer.address() as AddressInfo).port;
    closedServer.close();
    await once(closedServer, "close");

    const connRefused = (await postWebhook(
      {
        url: new URL(`http://hooks.test:${closedPort}/ok`),
        headers: {},
        body: "x",
        service: "Test",
        destination: "hooks.test",
      },
      { policy: allowAll, resolveAll: localDns },
    ).catch((error: unknown) => error)) as NotificationDeliveryError;
    expect(connRefused).toMatchObject({ permanent: false });
    expect(connRefused.message).toContain("ECONNREFUSED");
    http.globalAgent.destroy();
  });

  it("refuses to connect when the host resolves to loopback without the opt-in", async () => {
    const before = received.length;
    await expect(
      postWebhook(
        {
          url: new URL(`${base}/ok`),
          headers: {},
          body: "x",
          service: "Test",
          destination: "hooks.test",
        },
        { policy: { mode: "none" }, resolveAll: localDns },
      ),
    ).rejects.toBeInstanceOf(WebhookUrlError);
    expect(received).toHaveLength(before);
  });

  it("checks the address again at connect time (DNS rebinding) and does not reuse keep-alive sockets across calls", async () => {
    let calls = 0;
    // First answer (validation) is public, the second (socket lookup) is loopback.
    const rebinding: ResolveAll = async () => {
      const current = calls;
      calls += 1;
      return current === 0 ? await publicDns("x") : await localDns("x");
    };
    const before = received.length;
    await expect(
      postWebhook(
        {
          url: new URL(`${base}/ok`),
          headers: {},
          body: "x",
          service: "Test",
          destination: "hooks.test",
        },
        { policy: { mode: "none" }, resolveAll: rebinding },
      ),
    ).rejects.toBeInstanceOf(WebhookUrlError);
    expect(received).toHaveLength(before);

    // A succeeding call followed by a rebind to loopback must still invoke guarded lookup (agent: false).
    let lookups = 0;
    const allowThenBlock: ResolveAll = async () => {
      const current = lookups;
      lookups += 1;
      return current < 2 ? await localDns("x") : [{ address: "169.254.169.254", family: 4 }];
    };
    await expect(
      postWebhook(
        {
          url: new URL(`${base}/ok`),
          headers: {},
          body: "x",
          service: "Test",
          destination: "hooks.test",
        },
        { policy: allowAll, resolveAll: allowThenBlock },
      ),
    ).resolves.toMatchObject({ status: 204 });
    await expect(
      postWebhook(
        {
          url: new URL(`${base}/ok`),
          headers: {},
          body: "x",
          service: "Test",
          destination: "hooks.test",
        },
        { policy: allowAll, resolveAll: allowThenBlock },
      ),
    ).rejects.toBeInstanceOf(WebhookUrlError);
  });
});

describe(describeResponseBody, () => {
  it("extracts JSON message/error fields and ignores blank input", () => {
    expect(describeResponseBody("")).toBe("");
    expect(describeResponseBody("   ")).toBe("");
    expect(describeResponseBody(JSON.stringify({ error: "bad_token" }))).toBe("bad_token");
    expect(describeResponseBody(JSON.stringify({ errorDescription: "invalid scope" }))).toBe(
      "invalid scope",
    );
    expect(describeResponseBody(JSON.stringify({ error_description: "expired" }))).toBe("expired");
  });

  it("ignores HTML, takes the first line, and truncates to 200 characters", () => {
    expect(describeResponseBody("<!DOCTYPE html><html><body>Error</body></html>")).toBe("");
    expect(describeResponseBody("<html><body>Error</body></html>")).toBe("");
    expect(describeResponseBody("first line\nsecond line")).toBe("first line");
    expect(describeResponseBody("a".repeat(250))).toHaveLength(200);
  });
});
