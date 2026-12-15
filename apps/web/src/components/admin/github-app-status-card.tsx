import { ExternalLinkIcon, KeyRoundIcon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { GitHubAppView } from "@/server/queries/github-app";

export const NoGitHubAppsCard = () => (
  <section
    aria-labelledby="github-app-status-empty"
    className="grid gap-4 rounded-lg border bg-card p-4 sm:p-5"
  >
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 id="github-app-status-empty" className="font-medium">
          No GitHub Apps yet
        </h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Dependency checks work without an App (notify only). Update pull requests and private
          repositories need one.
        </p>
      </div>
      <Badge variant="secondary" className="text-muted-foreground">
        Not configured
      </Badge>
    </div>
  </section>
);

export const GitHubAppStatusCard = ({ app }: { app: GitHubAppView }) => {
  const headingId = `github-app-status-${app.appId}`;
  const badgeLabel = app.keyReadable ? "Configured" : "Key unreadable";
  const badgeClass = app.keyReadable
    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
    : "bg-amber-500/10 text-amber-700 dark:text-amber-400";

  return (
    <section
      aria-labelledby={headingId}
      className="grid gap-4 rounded-lg border bg-card p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id={headingId} className="font-medium">
            {app.slug}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Members install this App on the repositories RepoPulse may open dependency update pull
            requests in.
          </p>
        </div>
        <Badge variant="secondary" className={badgeClass}>
          {badgeLabel}
        </Badge>
      </div>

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
          the App&apos;s settings on GitHub and update it below.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {app.settingsUrl !== "" ? (
          <Button asChild variant="outline" size="sm">
            <a href={app.settingsUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLinkIcon />
              App settings on GitHub
            </a>
          </Button>
        ) : null}
        {app.publicUrl !== "" ? (
          <Button asChild variant="outline" size="sm">
            <a href={app.publicUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLinkIcon />
              Public page (install)
            </a>
          </Button>
        ) : null}
      </div>
    </section>
  );
};
