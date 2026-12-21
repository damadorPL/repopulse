"use client";

import { ExternalLinkIcon, ShieldAlertIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { dismissAdvisoryAction } from "@/server/actions/dependencies";
import type { DependencyAdvisoryView } from "@/server/queries/dependencies";

interface AdvisoriesSectionProps {
  projectId: string;
  advisories: DependencyAdvisoryView[];
}

const SEVERITY_BADGE_CLASSES: Record<DependencyAdvisoryView["severity"], string> = {
  CRITICAL: "border-destructive/40 bg-destructive/15 text-destructive",
  HIGH: "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300",
  MEDIUM: "border-yellow-500/40 bg-yellow-500/15 text-yellow-700 dark:text-yellow-300",
  LOW: "border-border bg-muted text-muted-foreground",
  UNKNOWN: "border-border bg-muted text-muted-foreground",
};

export const AdvisoriesSection = ({ projectId, advisories }: AdvisoriesSectionProps) => {
  const [showDismissed, setShowDismissed] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const active = advisories.filter((a) => a.dismissedAt === null);
  const dismissed = advisories.filter((a) => a.dismissedAt !== null);
  const visible = showDismissed ? advisories : active;

  const handleToggleDismiss = (row: DependencyAdvisoryView) => {
    const nextDismissed = row.dismissedAt === null;
    setPendingId(row.id);
    startTransition(async () => {
      const result = await dismissAdvisoryAction({
        projectId,
        advisoryId: row.id,
        dismissed: nextDismissed,
      });
      setPendingId(null);
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      toast.success(nextDismissed ? "Advisory dismissed" : "Advisory restored");
    });
  };

  if (advisories.length === 0) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <ShieldAlertIcon className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden />
        <span>No known vulnerabilities found in scanned dependencies.</span>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {dismissed.length > 0 ? (
        <div className="flex items-center justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setShowDismissed((prev) => !prev)}
          >
            {showDismissed
              ? `Hide dismissed (${dismissed.length})`
              : `Show dismissed (${dismissed.length})`}
          </Button>
        </div>
      ) : null}

      {visible.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          All {dismissed.length} advisories are dismissed.
        </p>
      ) : (
        <div className="divide-y divide-border rounded-lg border border-border">
          {visible.map((row) => {
            const busy = isPending && pendingId === row.id;
            const cve = row.aliases.find((a) => a.startsWith("CVE-"));
            return (
              <div
                key={row.id}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className={SEVERITY_BADGE_CLASSES[row.severity]}>
                      {row.severity}
                    </Badge>
                    <span className="font-mono text-sm font-medium">
                      {row.packageName}@{row.installedVersion}
                    </span>
                    <Badge variant="secondary" className="text-xs">
                      {row.isDirect ? "direct" : "transitive"}
                    </Badge>
                    {row.fixedVersion !== null ? (
                      <span className="text-xs text-muted-foreground">
                        Fix: <span className="font-mono">{row.fixedVersion}</span>
                      </span>
                    ) : null}
                  </div>
                  <p className="text-sm text-foreground">{row.summary}</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span>{row.manifestPath}</span>
                    {row.advisoryUrl !== null ? (
                      <a
                        href={row.advisoryUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 hover:text-foreground"
                      >
                        {row.advisoryId}
                        {cve !== undefined ? ` (${cve})` : ""}
                        <ExternalLinkIcon className="size-3" aria-hidden />
                      </a>
                    ) : (
                      <span>
                        {row.advisoryId}
                        {cve !== undefined ? ` (${cve})` : ""}
                      </span>
                    )}
                    {row.dismissedAt !== null ? <span>Dismissed</span> : null}
                  </div>
                </div>
                <div className="shrink-0">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => handleToggleDismiss(row)}
                  >
                    {row.dismissedAt === null ? "Dismiss" : "Restore"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
