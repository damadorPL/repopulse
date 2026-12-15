import { CircleCheckIcon, ShieldCheckIcon, TriangleExclamationPointIcon } from "lucide-react";
import type { Metadata } from "next";

import { resolveAppBaseUrl } from "@repopulse/notifications";

import {
  CreateGitHubAppForm,
  GitHubAppWebhooksCard,
  ManualGitHubAppForm,
  RemoveGitHubAppButton,
} from "@/components/admin/github-app-settings";
import { GitHubAppStatusCard, NoGitHubAppsCard } from "@/components/admin/github-app-status-card";
import { callbackErrorMessage, githubAppWebhookTarget } from "@/lib/github-app";
import { listGitHubAppViews } from "@/server/queries/github-app";
import { requireSuperAdmin } from "@/server/session";

export const metadata: Metadata = { title: "GitHub Apps · Admin · RepoPulse" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const first = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

const AdminGitHubAppPage = async ({ searchParams }: { searchParams: SearchParams }) => {
  const admin = await requireSuperAdmin();
  const [apps, params] = await Promise.all([listGitHubAppViews(admin.githubLogin), searchParams]);
  const created = first(params.created) === "1";
  const error = callbackErrorMessage(first(params.error));
  const appBaseUrl = resolveAppBaseUrl().replace(/\/+$/u, "");
  const webhookTarget = githubAppWebhookTarget(appBaseUrl);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">GitHub Apps</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          RepoPulse GitHub Apps let Dependencies open update pull requests as a bot, with
          short-lived tokens limited to one repository, and read private repositories. You can
          configure multiple Apps (for example, one per organization or account); RepoPulse
          auto-detects which installed App covers each repository.
        </p>
      </div>

      {created && apps.length > 0 ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-800 dark:text-emerald-300"
        >
          <CircleCheckIcon className="mt-px size-4 shrink-0" aria-hidden />
          <span>
            The GitHub App was created and saved. Members can now install it from their dependency
            projects.
          </span>
        </p>
      ) : null}
      {error !== null && error.length > 0 ? (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <TriangleExclamationPointIcon className="mt-px size-4 shrink-0" aria-hidden />
          <span>{error}</span>
        </p>
      ) : null}

      {apps.length === 0 ? (
        <NoGitHubAppsCard />
      ) : (
        <div className="space-y-6">
          {apps.map((app) => (
            <div key={app.appId} className="space-y-3 rounded-xl border bg-muted/20 p-3 sm:p-4">
              <GitHubAppStatusCard app={app} />
              <GitHubAppWebhooksCard app={app} target={webhookTarget} />
              <RemoveGitHubAppButton appId={app.appId} slug={app.slug} />
            </div>
          ))}
        </div>
      )}

      <CreateGitHubAppForm appBaseUrl={appBaseUrl} hasApps={apps.length > 0} />
      <ManualGitHubAppForm />

      <p className="flex items-start gap-2 text-xs text-muted-foreground">
        <ShieldCheckIcon className="mt-px size-3.5 shrink-0" aria-hidden />
        <span>
          The private key and the webhook secret are encrypted with{" "}
          <code className="text-[11px]">TOKEN_ENCRYPTION_KEY</code> and never sent back to the
          browser. RepoPulse checks each member&apos;s own GitHub permission on a repository before
          it opens a pull request there.
        </span>
      </p>
    </div>
  );
};

export default AdminGitHubAppPage;
