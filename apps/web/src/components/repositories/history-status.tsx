"use client";

import { LoaderCircleIcon, RotateCcwClockIcon, TriangleExclamationPointIcon } from "lucide-react";
import { useTransition } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { formatWait } from "@/lib/format-wait";
import { requestDeepBackfillAction } from "@/server/actions/backfill";
import type { RepositoryHistory } from "@/server/queries/feed";

// UTC, so the server render and the browser agree on the month.
const monthYear = new Intl.DateTimeFormat("en", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

const describe = (history: RepositoryHistory, releaseCount: number): string => {
  switch (history.status) {
    case "NONE": {
      return "History import pending";
    }
    case "QUEUED":
    case "RUNNING": {
      return "Importing history…";
    }
    case "PARTIAL": {
      return `Partial history: ${plural(releaseCount, "newest release")}`;
    }
    case "ERROR": {
      return "History import failed";
    }
    case "DONE": {
      if (releaseCount === 0) {
        return "History: no releases yet";
      }
      return `History: ${plural(releaseCount, "release")}${history.oldestAt ? ` since ${monthYear.format(history.oldestAt)}` : ""}`;
    }
    default: {
      history.status satisfies never;
      return "";
    }
  }
};

/**
 * The repository card's history line: backfill status, plus "Load older releases" while GitHub has
 * more and the hard cap is not reached, or "Retry" after a failed import.
 */
export const HistoryStatus = ({
  repositoryId,
  history,
  releaseCount,
  canLoadOlder,
}: {
  repositoryId: string;
  history: RepositoryHistory;
  releaseCount: number;
  canLoadOlder: boolean;
}) => {
  const [pending, startTransition] = useTransition();
  const importing = history.status === "QUEUED" || history.status === "RUNNING";
  const failed = history.status === "ERROR";
  let action: string | null = null;
  if (failed) {
    action = "Retry";
  } else if (canLoadOlder) {
    action = "Load older releases";
  }

  const request = () => {
    startTransition(async () => {
      const result = await requestDeepBackfillAction({ repositoryId });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      const { data } = result;
      switch (data.status) {
        case "QUEUED": {
          toast.info(
            `Importing ${data.retry ? "the release history" : "older releases"} of ${data.fullName}…`,
            {
              description: "They appear in the feed as already read, without notifications.",
            },
          );
          break;
        }
        case "COOLDOWN": {
          toast.info(`Older releases of ${data.fullName} were requested recently`, {
            description: `History imports are limited to one every ${data.cooldownMinutes === 1 ? "minute" : `${data.cooldownMinutes} minutes`}. Try again in ${formatWait(data.retryAfterSeconds)}.`,
          });
          break;
        }
        case "IN_PROGRESS": {
          toast.info(`The history of ${data.fullName} is already being imported.`);
          break;
        }
        case "COMPLETE": {
          toast.info(`The full release history of ${data.fullName} is already imported.`);
          break;
        }
        case "AT_CAP": {
          toast.info(`${data.fullName} already holds the maximum of ${data.hardCap} releases.`);
          break;
        }
        default: {
          data satisfies never;
          break;
        }
      }
    });
  };

  let icon: ReactNode = <RotateCcwClockIcon className="size-3.5" aria-hidden />;
  if (importing) {
    icon = <LoaderCircleIcon className="size-3.5 motion-safe:animate-spin" aria-hidden />;
  } else if (failed) {
    icon = <TriangleExclamationPointIcon className="size-3.5" aria-hidden />;
  }

  return (
    <div
      className={
        failed
          ? "flex min-w-0 items-start gap-1 text-amber-700 dark:text-amber-400"
          : "flex min-w-0 items-start gap-1"
      }
    >
      <dt className="sr-only">History</dt>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span>{describe(history, releaseCount)}</span>
        {action === null ? null : (
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0 text-xs"
            onClick={request}
            disabled={pending}
          >
            {pending ? "Requesting…" : action}
          </Button>
        )}
      </dd>
    </div>
  );
};
