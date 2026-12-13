"use client";

import { RefreshCwIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const POLL_RUNNING_MS = 30_000;
const POLL_UNHEALTHY_MS = 5000;

/**
 * Keeps the Services healthchecks on Admin → Dependencies current: offers a manual Refresh button
 * and re-checks automatically while the tab is visible (every 5 s until `deps-worker` reports, then
 * every 30 s matching its heartbeat interval).
 */
export const DepsServicesRefresh = ({ workerRunning }: { workerRunning: boolean }) => {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const refresh = () => {
    startTransition(() => {
      router.refresh();
    });
  };

  const triggerRefresh = useEffectEvent(() => {
    startTransition(() => {
      router.refresh();
    });
  });

  useEffect(() => {
    let pendingRefresh = false;
    const intervalMs = workerRunning ? POLL_RUNNING_MS : POLL_UNHEALTHY_MS;

    const trigger = () => {
      if (document.visibilityState === "hidden") {
        pendingRefresh = true;
        return;
      }
      pendingRefresh = false;
      triggerRefresh();
    };

    const onVisibilityChange = () => {
      if (pendingRefresh && document.visibilityState === "visible") {
        pendingRefresh = false;
        triggerRefresh();
      }
    };

    const timer = setInterval(trigger, intervalMs);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [workerRunning]);

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={refresh}
      disabled={pending}
      className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
      aria-label="Refresh service healthchecks"
    >
      <RefreshCwIcon
        className={cn("size-3.5", pending && "motion-safe:animate-spin")}
        aria-hidden
      />
      Refresh
    </Button>
  );
};
