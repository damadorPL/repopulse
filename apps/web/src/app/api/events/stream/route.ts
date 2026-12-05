import { parseRealtimeEvent, serializeRealtimeEvent } from "@repopulse/queue/events";

import { getCurrentUserOrThrow, UnauthorizedError } from "@/lib/auth";
import { isRealtimeConfigured, subscribeUserEvents } from "@/server/realtime";

/** Comment lines keep proxies (Traefik in Coolify) from closing an idle stream. */
const HEARTBEAT_MS = 25_000;
/** Reconnect delay suggested to EventSource after a dropped connection. */
const RETRY_MS = 5000;

/**
 * Shutdown signal aborted on SIGTERM/SIGINT so Next.js standalone drains open
 * keep-alive SSE connections promptly instead of hitting Docker's SIGKILL timeout.
 */
let shutdownController = new AbortController();
let shutdownHookRegistered = false;

const closeAllStreams = (): void => {
  const current = shutdownController;
  shutdownController = new AbortController();
  current.abort();
};

const getShutdownSignal = (): AbortSignal => {
  if (!shutdownHookRegistered) {
    shutdownHookRegistered = true;
    process.once("SIGTERM", closeAllStreams);
    process.once("SIGINT", closeAllStreams);
  }
  return shutdownController.signal;
};

/**
 * GET /api/events/stream: Server-Sent Events for the signed-in user. Relays the worker's
 * Redis Pub/Sub channel `user:{userId}:events` as `data:` frames (one JSON `RealtimeEvent` each).
 */
export const GET = async (request: Request): Promise<Response> => {
  let userId: string;
  try {
    const user = await getCurrentUserOrThrow();
    userId = user.id;
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      return new Response("Unauthorized", { status: 401 });
    }
    throw error;
  }
  // EventSource retries non-200 responses only on network errors; a 503 stops it for good.
  if (!isRealtimeConfigured()) {
    return new Response("Live updates are not configured", { status: 503 });
  }

  const shutdownSignal = getShutdownSignal();

  const encoder = new TextEncoder();
  let cleanup: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let unsubscribe: (() => Promise<void>) | undefined;

      const handleCleanup = () => {
        if (closed) {
          return;
        }
        closed = true;
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", handleCleanup);
        shutdownSignal.removeEventListener("abort", handleCleanup);
        const unsub = unsubscribe;
        unsubscribe = undefined;
        if (unsub) {
          void unsub();
        }
        try {
          controller.close();
        } catch {
          // Already closed by the runtime.
        }
      };

      const send = (chunk: string) => {
        if (closed) {
          return;
        }
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          handleCleanup();
        }
      };

      const heartbeat = setInterval(() => {
        send(": ping\n\n");
      }, HEARTBEAT_MS);

      cleanup = handleCleanup;

      // The client navigated away, closed the tab, lost the connection, or the server is shutting down.
      request.signal.addEventListener("abort", handleCleanup, { once: true });
      shutdownSignal.addEventListener("abort", handleCleanup, { once: true });

      const isClosed = () => closed;
      send(`retry: ${RETRY_MS}\n: connected\n\n`);
      void (async () => {
        try {
          const unsub = await subscribeUserEvents(userId, (message) => {
            const event = parseRealtimeEvent(message);
            if (event) {
              send(`data: ${serializeRealtimeEvent(event)}\n\n`);
            }
          });
          if (isClosed()) {
            void unsub();
          } else {
            unsubscribe = unsub;
          }
        } catch (error: unknown) {
          console.error("[sse] could not subscribe", error);
          // Ending the stream makes EventSource reconnect after `retry`.
          handleCleanup();
        }
      })();
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // Disable response buffering in nginx-style proxies.
      "X-Accel-Buffering": "no",
    },
  });
};
