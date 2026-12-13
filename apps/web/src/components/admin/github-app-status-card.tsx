import { ExternalLinkIcon, KeyRoundIcon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { GitHubAppView } from "@/server/queries/github-app";

const appStatusMeta = (
  app: GitHubAppView,
): {
  title: string;
  description: string;
  badgeLabel: string;
  badgeClass: string;
} => {
  if (!app.configured) {
    return {
      title: "No GitHub App yet",
      description:
        "Dependency checks work without an App (notify only). Update pull requests and private repositories need one.",
      badgeLabel: "Not configured",
      badgeClass: "text-muted-foreground",
    };
  }
  return {
    title: app.slug ?? "GitHub App",
    description:
      "Members install this App on the repositories RepoPulse may open dependency update pull requests in.",
    badgeLabel: app.keyReadable ? "Configured" : "Key unreadable",
    badgeClass: app.keyReadable
      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
      : "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  };
};

const ConfiguredAppDetails = ({ app }: { app: GitHubAppView }) => (
  <>
    <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
      <div>
        <dt className="text-xs text-muted-foreground">App ID</dt>
        <dd className="font-mono tabular-nums">{app.appId}</dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">Slug</dt>
        <dd className="font-mono">{app.slug}</dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">Owner</dt>
        <dd>{app.owner ?? "Unknown"}</dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">Credentials</dt>
        <dd className="flex flex-wrap gap-1.5">
          <Badge variant="outline" className="rounded-full text-[11px]">
            <KeyRoundIcon className="size-3" aria-hidden />
            {app.keyReadable ? "Key saved" : "Key saved, can't be decrypted"}
          </Badge>
          <Badge variant="outline" className="rounded-full text-[11px] text-muted-foreground">
            {app.webhookSecretSaved ? "Webhook secret saved" : "No webhook secret"}
          </Badge>
        </dd>
      </div>
    </dl>
    {app.keyReadable ? null : (
      <p role="alert" className="text-sm text-amber-700 dark:text-amber-400">
        The saved private key can&apos;t be decrypted (was{" "}
        <code className="text-[12px]">TOKEN_ENCRYPTION_KEY</code> changed?). Generate a new key in
        the App&apos;s settings on GitHub and save it below.
      </p>
    )}
    <div className="flex flex-wrap gap-2">
      {app.settingsUrl !== null && app.settingsUrl !== "" ? (
        <Button asChild variant="outline" size="sm">
          <a href={app.settingsUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLinkIcon />
            App settings on GitHub
          </a>
        </Button>
      ) : null}
      {app.publicUrl !== null && app.publicUrl !== "" ? (
        <Button asChild variant="outline" size="sm">
          <a href={app.publicUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLinkIcon />
            Public page (install)
          </a>
        </Button>
      ) : null}
    </div>
  </>
);

export const GitHubAppStatusCard = ({ app }: { app: GitHubAppView }) => {
  const meta = appStatusMeta(app);

  return (
    <section
      aria-labelledby="github-app-status"
      className="grid gap-4 rounded-lg border bg-card p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="github-app-status" className="font-medium">
            {meta.title}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">{meta.description}</p>
        </div>
        <Badge variant="secondary" className={meta.badgeClass}>
          {meta.badgeLabel}
        </Badge>
      </div>

      {app.configured ? <ConfiguredAppDetails app={app} /> : null}
    </section>
  );
};
