"use client";

import type { Route } from "next";
import { useRouter } from "next/navigation";
import { startTransition, useEffect, useEffectEvent } from "react";
import { toast } from "sonner";

import { parseRealtimeEvent } from "@repopulse/queue/events";
import type { RealtimeEvent } from "@repopulse/queue/events";

import { DEFAULT_TOAST_DURATION_MS } from "@/components/ui/sonner";
import { dependencyProjectHref } from "@/lib/dependency-list-filters";
import { feedHref } from "@/lib/feed-filters";
import { depsScanToastId, syncToastId } from "@/lib/toast-ids";

type NewReleaseEvent = Extract<RealtimeEvent, { type: "NEW_RELEASE" }>;

/** NEW_RELEASE events arriving within this window are shown as one toast and one refresh. */
const BATCH_WINDOW_MS = 500;
/** Coalesce bursty sync/scan/backfill completion events into a single `router.refresh()`. */
const REFRESH_COALESCE_MS = 400;

/** Only GitHub links from the event are opened (the payload comes from our worker, but stay strict). */
const isGitHubUrl = (url: string | null): url is string =>
  url?.startsWith("https://github.com/") ?? false;

const PR_LABEL = {
  OPEN: "opened",
  MERGED: "merged",
  CLOSED: "closed without merging",
} as const;

/**
 * Subscribes to `/api/events/stream` and keeps the dashboard live: toasts for new releases and
 * manual-sync outcomes, dependency checks and update pull requests, a quiet refresh after a history backfill, plus `router.refresh()` so the server-rendered feed, sidebar and unread
 * counters update without a page reload. EventSource reconnects on its own; after a reconnect
 * the page refreshes once, since events sent while disconnected are lost.
 */
export const SseListener = () => {
  const router = useRouter();

  const refreshPage = useEffectEvent(() => {
    startTransition(() => {
      router.refresh();
    });
  });

  const navigateTo = useEffectEvent((href: Route) => {
    router.push(href);
  });

  useEffect(() => {
    if (typeof EventSource === "undefined") {
      return;
    }

    const source = new EventSource("/api/events/stream");
    let pending: NewReleaseEvent[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingRefresh = false;
    let hasConnected = false;

    const triggerRefresh = () => {
      if (document.visibilityState === "hidden") {
        pendingRefresh = true;
        return;
      }
      pendingRefresh = false;
      refreshPage();
    };

    const onVisibilityChange = () => {
      if (pendingRefresh && document.visibilityState === "visible") {
        pendingRefresh = false;
        refreshPage();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);

    const refresh = () => {
      if (refreshTimer) {
        clearTimeout(refreshTimer);
      }
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        triggerRefresh();
      }, REFRESH_COALESCE_MS);
    };

    const flushReleases = () => {
      flushTimer = undefined;
      const releases = pending;
      pending = [];
      if (releases.length === 0) {
        return;
      }

      const [first] = releases;
      if (releases.length === 1 && first) {
        toast(`New release: ${first.repositoryName} ${first.tagName}`, {
          action: {
            label: "Open",
            onClick: () => {
              navigateTo(feedHref({}, first.releaseId));
            },
          },
        });
      } else {
        const repositories = [...new Set(releases.map((r) => r.repositoryName))];
        toast(`${releases.length} new releases`, {
          description:
            repositories.length <= 3
              ? repositories.join(", ")
              : `${repositories.slice(0, 3).join(", ")} and ${repositories.length - 3} more`,
        });
      }
      refresh();
    };

    const handle = (event: RealtimeEvent) => {
      switch (event.type) {
        case "NEW_RELEASE": {
          pending.push(event);
          if (flushTimer) {
            break;
          }
          flushTimer = setTimeout(flushReleases, BATCH_WINDOW_MS);
          break;
        }
        case "SYNC_STARTED": {
          toast.loading(`Syncing ${event.repositoryName}…`, {
            id: syncToastId(event.repositoryId),
          });
          break;
        }
        case "SYNC_COMPLETED": {
          const id = syncToastId(event.repositoryId);
          if (event.newReleases > 0) {
            toast.success(
              `${event.newReleases} new release${event.newReleases === 1 ? "" : "s"} in ${event.repositoryName}`,
              { id, duration: DEFAULT_TOAST_DURATION_MS },
            );
          } else {
            toast.success(`${event.repositoryName} is up to date`, {
              id,
              duration: DEFAULT_TOAST_DURATION_MS,
            });
          }
          refresh();
          break;
        }
        case "SYNC_FAILED": {
          const id = syncToastId(event.repositoryId);
          if (event.reason === "RATE_LIMITED") {
            toast.warning(event.message, { id, duration: DEFAULT_TOAST_DURATION_MS });
          } else {
            toast.error(event.message, { id, duration: DEFAULT_TOAST_DURATION_MS });
          }
          refresh();
          break;
        }
        case "DEPS_SCAN_COMPLETED": {
          const open = {
            label: "Open",
            onClick: () => {
              navigateTo(dependencyProjectHref(event.fullName));
            },
          };
          const id = depsScanToastId(event.projectId);
          if (event.outdated === 0) {
            toast.success(`${event.fullName}: dependencies are up to date`, {
              id,
              duration: DEFAULT_TOAST_DURATION_MS,
            });
          } else {
            const majors = event.majors > 0 ? ` (${event.majors} major)` : "";
            toast(
              `${event.fullName}: ${event.outdated} outdated dependenc${event.outdated === 1 ? "y" : "ies"}${majors}`,
              { id, duration: DEFAULT_TOAST_DURATION_MS, action: open },
            );
          }
          refresh();
          break;
        }
        case "DEPS_SCAN_FAILED": {
          toast.warning(`Dependency check failed for ${event.fullName}`, {
            id: depsScanToastId(event.projectId),
            duration: DEFAULT_TOAST_DURATION_MS,
            description: event.message,
          });
          refresh();
          break;
        }
        case "DEPS_PULL_REQUEST_UPDATED": {
          const pr = event.number === null ? "pull request" : `#${event.number}`;
          const url = event.htmlUrl;
          const action = isGitHubUrl(url)
            ? { label: "View", onClick: () => window.open(url, "_blank", "noopener,noreferrer") }
            : {
                label: "Open",
                onClick: () => {
                  navigateTo(dependencyProjectHref(event.fullName));
                },
              };
          if (event.state === "FAILED") {
            toast.warning(`Could not update the dependency pull request for ${event.fullName}`, {
              description: event.message,
              action,
            });
          } else if (event.state === "EDITED") {
            toast.warning(`${event.fullName} ${pr} was changed by someone else`, {
              description: "RepoPulse no longer updates this pull request.",
              action,
            });
          } else {
            toast(`${event.fullName}: update ${pr} ${PR_LABEL[event.state]}`, { action });
          }
          refresh();
          break;
        }
        case "HISTORY_BACKFILLED": {
          // History is stored as read: update the page (status line, "Load more") without a toast.
          refresh();
          break;
        }
        default: {
          event satisfies never;
        }
      }
    };

    source.addEventListener("open", () => {
      if (hasConnected) {
        refresh();
      }
      hasConnected = true;
    });
    source.addEventListener("message", (message: MessageEvent<string>) => {
      const event = parseRealtimeEvent(message.data);
      if (event) {
        handle(event);
      }
    });

    return () => {
      source.close();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (flushTimer) {
        clearTimeout(flushTimer);
      }
      if (refreshTimer) {
        clearTimeout(refreshTimer);
      }
    };
  }, []);

  return null;
};
