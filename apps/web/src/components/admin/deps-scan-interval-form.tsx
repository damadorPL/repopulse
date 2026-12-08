"use client";

import { ClockIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useOptimistic, useTransition } from "react";
import { toast } from "sonner";

import { DEFAULT_DEPS_SCAN_INTERVAL_HOURS } from "@repopulse/deps/limits";
import type { ScanIntervalHours } from "@repopulse/deps/limits";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SCAN_INTERVAL_OPTIONS } from "@/lib/dependency-settings";
import { setDepsDefaultScanIntervalAction } from "@/server/actions/dependencies-admin";

export const DepsScanIntervalForm = ({
  defaultScanIntervalHours,
}: {
  defaultScanIntervalHours: ScanIntervalHours;
}) => {
  const router = useRouter();
  const [hours, setOptimisticHours] = useOptimistic(defaultScanIntervalHours);
  const [pending, startTransition] = useTransition();

  const activeLabel =
    SCAN_INTERVAL_OPTIONS.find((option) => option.value === hours)?.label ?? `Every ${hours} hours`;

  const select = (next: ScanIntervalHours) => {
    if (next === hours) {
      return;
    }
    startTransition(async () => {
      setOptimisticHours(next);
      const result = await setDepsDefaultScanIntervalAction({ scanIntervalHours: next });
      if (!result.ok) {
        if (result.error.code === "UNAUTHORIZED") {
          router.push("/login");
        }
        toast.error(result.error.message);
        return;
      }
      const nextLabel =
        SCAN_INTERVAL_OPTIONS.find((option) => option.value === result.data.scanIntervalHours)
          ?.label ?? `Every ${result.data.scanIntervalHours} hours`;
      toast.success("Default check interval saved", {
        description: `New dependency projects will be checked ${nextLabel.toLowerCase()}.`,
      });
      router.refresh();
    });
  };

  return (
    <section
      aria-labelledby="deps-scan-interval-heading"
      className="space-y-4 rounded-lg border bg-card p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ClockIcon className="size-4 text-muted-foreground" aria-hidden />
          <h3 id="deps-scan-interval-heading" className="text-base font-medium">
            Default check interval
          </h3>
          {hours === DEFAULT_DEPS_SCAN_INTERVAL_HOURS ? null : (
            <Badge variant="secondary" className="text-[10px]">
              Custom
            </Badge>
          )}
        </div>
        <span className="text-xs text-muted-foreground">Active: {activeLabel}</span>
      </div>

      <p className="text-sm text-muted-foreground">
        How often newly added dependency projects are checked for outdated packages. Members can
        still override this per project.
      </p>

      <div
        className="flex flex-wrap gap-2"
        role="group"
        aria-labelledby="deps-scan-interval-heading"
      >
        {SCAN_INTERVAL_OPTIONS.map((option) => {
          const selected = hours === option.value;
          return (
            <Button
              key={option.value}
              type="button"
              size="sm"
              variant={selected ? "default" : "outline"}
              aria-pressed={selected}
              disabled={pending}
              onClick={() => {
                select(option.value);
              }}
            >
              {option.label}
              {option.value === DEFAULT_DEPS_SCAN_INTERVAL_HOURS ? " (Default)" : ""}
            </Button>
          );
        })}
      </div>
    </section>
  );
};
