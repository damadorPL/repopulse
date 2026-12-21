import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  LockIcon,
  TriangleExclamationPointIcon,
} from "lucide-react";
import type { Metadata, Route } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Suspense } from "react";
import type { ReactNode } from "react";

import { AdvisoriesSection } from "@/components/dependencies/advisories-section";
import { AppStatusBanner } from "@/components/dependencies/app-status-banner";
import { CheckNowButton } from "@/components/dependencies/check-now-button";
import {
  AllowBreakingRulesEditor,
  DependencySettingsForm,
  IgnoreRulesEditor,
} from "@/components/dependencies/dependency-settings-form";
import {
  DepsDisabledNotice,
  DepsWorkerMissingNotice,
  OutdatedCounts,
} from "@/components/dependencies/deps-notices";
import { OutdatedTable } from "@/components/dependencies/outdated-table";
import { PullRequestsSection } from "@/components/dependencies/pull-requests-section";
import { RemoveProjectButton } from "@/components/dependencies/remove-project-button";
import { RelativeTime } from "@/components/feed/relative-time";
import { RepoAvatar } from "@/components/feed/repo-avatar";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { dependencyListHrefFrom } from "@/lib/dependency-list-filters";
import { PACKAGE_MANAGER_LABELS, updateModeLabel } from "@/lib/dependency-settings";
import type { LevelCounts } from "@/lib/dependency-settings";
import { repositorySettingsHref } from "@/lib/repo-list-filters";
import { toRoute } from "@/lib/route";
import { loadGitHubToken } from "@/server/action-result";
import {
  isDepsEnabled,
  lockfileRegenerationAvailable,
  readDepsWorkerStatus,
} from "@/server/deps-status";
import type { DepsWorkerStatus } from "@/server/deps-status";
import {
  getAppRepoStatus,
  getDependencyProject,
  listAvailableGitHubApps,
  planPullRequests,
} from "@/server/queries/dependencies";
import type {
  AppRepoStatus,
  AvailableGitHubApp,
  DependencyProjectDetail,
  PrOwnerView,
} from "@/server/queries/dependencies";
import { parseRepoSegment } from "@/server/queries/repository-settings";
import { requireUser } from "@/server/session";

export const generateMetadata = async ({
  params,
}: PageProps<"/dependencies/[owner]/[name]">): Promise<Metadata> => {
  const { owner, name } = await params;
  const slug = `${parseRepoSegment(owner) ?? owner}/${parseRepoSegment(name) ?? name}`;
  return { title: `${slug} · Dependencies · RepoPulse` };
};

const countOutdatedLevels = (updates: DependencyProjectDetail["updates"]): LevelCounts => {
  const outdated: LevelCounts = { major: 0, minor: 0, patch: 0, other: 0 };
  for (const row of updates) {
    if (row.status !== "OUTDATED") {
      continue;
    }
    if (row.level === "MAJOR") {
      outdated.major += 1;
    } else if (row.level === "MINOR") {
      outdated.minor += 1;
    } else if (row.level === "PATCH") {
      outdated.patch += 1;
    } else {
      outdated.other += 1;
    }
  }
  return outdated;
};

const canonicalProjectHref = (fullName: string, rawFrom: string | string[] | undefined): Route => {
  const from = Array.isArray(rawFrom) ? rawFrom[0] : rawFrom;
  const [canonicalOwner = "", canonicalName = ""] = fullName.split("/");
  const path = `/dependencies/${encodeURIComponent(canonicalOwner)}/${encodeURIComponent(canonicalName)}`;
  return toRoute(
    from !== undefined && from.length > 0 ? `${path}?from=${encodeURIComponent(from)}` : path,
  );
};

const Section = ({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) => (
  <section
    id={id}
    className="scroll-mt-6 rounded-lg border bg-card p-4 sm:p-5"
    aria-labelledby={`${id}-title`}
  >
    <h2 id={`${id}-title`} className="font-medium">
      {title}
    </h2>
    {description !== undefined && description !== null ? (
      <div className="mt-0.5 text-sm text-muted-foreground">{description}</div>
    ) : null}
    <div className="mt-4">{children}</div>
  </section>
);

/** Why the PR modes can't be chosen in Settings, or `null` (the action re-checks installation and write access). */
const prModeReason = (app: AppRepoStatus, prOwner: PrOwnerView): string | null => {
  if (prOwner.kind === "other") {
    return `PRs are managed by another RepoPulse user (${prOwner.ownerName}).`;
  }
  if (app.state === "not_configured") {
    return "the administrator has not set up the RepoPulse GitHub App.";
  }
  if (app.state === "not_installed") {
    return "install the GitHub App first.";
  }
  return null;
};

const DepsWorkerBanner = async ({
  workerPromise,
}: {
  workerPromise: Promise<DepsWorkerStatus>;
}) => {
  const worker = await workerPromise;
  return worker.state === "missing" ? <DepsWorkerMissingNotice /> : null;
};

const ProjectAppStatusBanner = async ({
  appPromise,
  prOwner,
  fullName,
}: {
  appPromise: Promise<AppRepoStatus>;
  prOwner: PrOwnerView;
  fullName: string;
}) => {
  const app = await appPromise;
  return <AppStatusBanner status={app} prOwner={prOwner} fullName={fullName} />;
};

const ProjectPullRequestsContent = async ({
  project,
  appPromise,
  workerPromise,
}: {
  project: DependencyProjectDetail;
  appPromise: Promise<AppRepoStatus>;
  workerPromise: Promise<DepsWorkerStatus>;
}) => {
  const [app, worker] = await Promise.all([appPromise, workerPromise]);
  const plans = planPullRequests(project, app, {
    lockfileRegeneration: lockfileRegenerationAvailable(worker),
  });
  return (
    <PullRequestsSection projectId={project.id} plans={plans} history={project.pullRequests} />
  );
};

const ProjectSettingsFormContent = async ({
  project,
  appPromise,
  availableAppsPromise,
}: {
  project: DependencyProjectDetail;
  appPromise: Promise<AppRepoStatus>;
  availableAppsPromise: Promise<AvailableGitHubApp[]>;
}) => {
  const [app, availableApps] = await Promise.all([appPromise, availableAppsPromise]);
  const { ignoreRules: _ignored, ...settingsValues } = project.settings;
  return (
    <DependencySettingsForm
      key={JSON.stringify(settingsValues)}
      projectId={project.id}
      fullName={project.fullName}
      values={settingsValues}
      prModeReason={prModeReason(app, project.prOwner)}
      availableApps={availableApps}
      detectedManifests={project.manifests.map((m) => m.path)}
    />
  );
};

const ScanStatusValue = ({
  scanStatus,
  lastScannedAt,
}: {
  scanStatus: DependencyProjectDetail["scanStatus"];
  lastScannedAt: DependencyProjectDetail["lastScannedAt"];
}) => {
  if (scanStatus === "SCANNING") {
    return "Re-checking…";
  }
  if (scanStatus === "QUEUED") {
    return "Check queued…";
  }
  return lastScannedAt ? <RelativeTime date={lastScannedAt} /> : "never";
};

const ProjectHeader = ({ project, busy }: { project: DependencyProjectDetail; busy: boolean }) => {
  const packageManagers = [...new Set(project.manifests.map((m) => m.packageManager))].toSorted();

  return (
    <header className="flex flex-col gap-4 sm:flex-row sm:items-start">
      <RepoAvatar src={project.avatarUrl} name={project.name} className="size-12" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="truncate text-xl font-semibold tracking-tight">{project.fullName}</h1>
          {project.isPrivate ? (
            <LockIcon className="size-4 text-muted-foreground" aria-label="Private repository" />
          ) : null}
          <a
            href={`https://github.com/${project.fullName}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground hover:text-foreground"
            aria-label={`${project.fullName} on GitHub`}
            title="Open on GitHub"
          >
            <ExternalLinkIcon className="size-4" />
          </a>
          <Badge variant="outline">{updateModeLabel(project.settings.updateMode)}</Badge>
          {project.tracked ? (
            <Link href={repositorySettingsHref(project.fullName)}>
              <Badge variant="secondary">Tracked</Badge>
            </Link>
          ) : null}
        </div>
        <dl className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <div className="flex items-center gap-1">
            <GitBranchIcon className="size-3.5" aria-hidden />
            <dt className="sr-only">Default branch</dt>
            <dd className="font-mono">{project.defaultBranch}</dd>
          </div>
          {packageManagers.length > 0 ? (
            <div className="flex items-center gap-1">
              <dt className="sr-only">Package managers</dt>
              <dd>{packageManagers.map((pm) => PACKAGE_MANAGER_LABELS[pm]).join(", ")}</dd>
            </div>
          ) : null}
          <div className="flex items-center gap-1">
            <dt>{busy ? "Status" : "Checked"}</dt>
            <dd>
              <ScanStatusValue
                scanStatus={project.scanStatus}
                lastScannedAt={project.lastScannedAt}
              />
            </dd>
          </div>
          {project.nextScanAt && !busy ? (
            <div className="flex items-center gap-1">
              <dt>Next check</dt>
              <dd>
                <RelativeTime date={project.nextScanAt} />
              </dd>
            </div>
          ) : null}
        </dl>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <CheckNowButton projectId={project.id} fullName={project.fullName} busy={busy} />
      </div>
    </header>
  );
};

const ScanErrorAlert = ({ scanError }: { scanError: string | null }) => (
  <p
    role="alert"
    className="flex items-start gap-2 rounded-lg border border-amber-300/60 bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-200"
  >
    <TriangleExclamationPointIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
    <span>
      <span className="font-medium">The last check failed.</span>{" "}
      {scanError ?? "Try “Check now” again later."}
    </span>
  </p>
);

const ManifestsTable = ({
  manifests,
  lastScannedAt,
}: {
  manifests: DependencyProjectDetail["manifests"];
  lastScannedAt: DependencyProjectDetail["lastScannedAt"];
}) => {
  if (manifests.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {lastScannedAt ? "No supported manifest was found." : "Not checked yet."}
      </p>
    );
  }

  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full min-w-xl text-sm" aria-label="Tracked manifests">
        <thead className="text-left text-xs text-muted-foreground">
          <tr className="border-b">
            <th className="px-3 py-2 font-medium">Path</th>
            <th className="p-2 font-medium">Package manager</th>
            <th className="p-2 font-medium">Lockfile</th>
            <th className="p-2 text-right font-medium">Dependencies</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {manifests.map((manifest) => (
            <tr key={manifest.id} className="align-top">
              <td className="px-3 py-2">
                <code className="font-mono text-xs">{manifest.path}</code>
                {manifest.warnings.map((warning) => (
                  <span
                    key={warning}
                    className="mt-1 flex items-start gap-1 text-xs text-amber-700 dark:text-amber-400"
                  >
                    <TriangleExclamationPointIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
                    {warning}
                  </span>
                ))}
              </td>
              <td className="p-2 text-xs">{PACKAGE_MANAGER_LABELS[manifest.packageManager]}</td>
              <td className="p-2">
                {manifest.lockfilePath !== null && manifest.lockfilePath.length > 0 ? (
                  <code className="font-mono text-xs">{manifest.lockfilePath}</code>
                ) : (
                  <span className="text-xs text-muted-foreground">—</span>
                )}
              </td>
              <td className="p-2 text-right tabular-nums">{manifest.dependencyCount}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

/**
 * A dependency project: header with the App status, outdated table, planned and
 * past pull requests, settings, detected manifests and the danger zone. Only the signed-in user's
 * own project; anything else is `notFound()`.
 */
const DependencyProjectPage = async ({
  params,
  searchParams,
}: PageProps<"/dependencies/[owner]/[name]">) => {
  const [{ owner, name }, query, user] = await Promise.all([params, searchParams, requireUser()]);
  const backHref = dependencyListHrefFrom(query.from);

  if (!(await isDepsEnabled())) {
    return (
      <div className="mx-auto max-w-5xl space-y-5">
        <Link
          href="/dependencies"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeftIcon className="size-4" aria-hidden />
          Dependencies
        </Link>
        <DepsDisabledNotice />
      </div>
    );
  }

  const project = await getDependencyProject(user.id, owner, name);
  if (!project) {
    notFound();
  }

  // Canonical casing: /dependencies/Vercel/Next.js → /dependencies/vercel/next.js.
  if (`${parseRepoSegment(owner)}/${parseRepoSegment(name)}` !== project.fullName) {
    redirect(canonicalProjectHref(project.fullName, query.from));
  }

  // Start slow external / Redis status queries eagerly so primary page chrome streams immediately.
  const appPromise = getAppRepoStatus(
    project.owner,
    project.name,
    project.githubRepoId,
    async () => await loadGitHubToken(user, "DependencyProjectPage"),
    project.settings.githubAppId,
  );
  const availableAppsPromise = listAvailableGitHubApps();
  const workerPromise = readDepsWorkerStatus();
  const outdated = countOutdatedLevels(project.updates);
  const busy = project.scanStatus === "QUEUED" || project.scanStatus === "SCANNING";

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <Link
        href={backHref}
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon className="size-4" aria-hidden />
        Dependencies
      </Link>

      <ProjectHeader project={project} busy={busy} />

      <Suspense fallback={null}>
        <DepsWorkerBanner workerPromise={workerPromise} />
      </Suspense>
      {project.scanStatus === "ERROR" ? <ScanErrorAlert scanError={project.scanError} /> : null}
      <Suspense fallback={<Skeleton className="h-14 w-full rounded-lg" />}>
        <ProjectAppStatusBanner
          appPromise={appPromise}
          prOwner={project.prOwner}
          fullName={project.fullName}
        />
      </Suspense>

      <Section
        id="outdated"
        title="Dependencies"
        description={
          project.lastScannedAt ? (
            <OutdatedCounts
              counts={outdated}
              emptyLabel="Everything is up to date under your policy"
            />
          ) : (
            "Not checked yet: results appear after the first check."
          )
        }
      >
        <OutdatedTable
          projectId={project.id}
          rows={project.updates}
          manifests={project.manifests}
          minReleaseAgeDays={project.settings.minReleaseAgeDays}
          trackedFullNames={project.trackedFullNames}
        />
      </Section>

      <Section
        id="advisories"
        title="Security advisories"
        description={
          project.lastScannedAt
            ? `${project.advisories.filter((a) => a.dismissedAt === null).length} active advisories from OSV.dev (direct & lockfile packages)`
            : "Not checked yet: results appear after the first check."
        }
      >
        <AdvisoriesSection projectId={project.id} advisories={project.advisories} />
      </Section>

      <Section
        id="pull-requests"
        title="Pull requests"
        description="One branch per group, repopulse/deps/<group>. Your repository's CI runs on them."
      >
        <Suspense fallback={<Skeleton className="h-28 w-full" />}>
          <ProjectPullRequestsContent
            project={project}
            appPromise={appPromise}
            workerPromise={workerPromise}
          />
        </Suspense>
      </Section>

      <Section
        id="settings"
        title="Settings"
        description="Only for this project. Policy changes re-check the project."
      >
        <Suspense fallback={<Skeleton className="h-56 w-full" />}>
          <ProjectSettingsFormContent
            project={project}
            appPromise={appPromise}
            availableAppsPromise={availableAppsPromise}
          />
        </Suspense>
        <div className="mt-6 border-t pt-5">
          <h3 className="text-sm font-medium">Ignore rules</h3>
          <p className="mt-0.5 mb-3 text-xs text-muted-foreground">
            Names may start and/or end with <code>*</code> (<code>@types/*</code>). A version range
            ignores only those versions.
          </p>
          <IgnoreRulesEditor projectId={project.id} rules={project.settings.ignoreRules} />
        </div>
        <div className="mt-6 border-t pt-5">
          <h3 className="text-sm font-medium">Breaking-update overrides</h3>
          <p className="mt-0.5 mb-3 text-xs text-muted-foreground">
            Allow updates above the project&apos;s maximum update level once (for an exact version)
            or always.
          </p>
          <AllowBreakingRulesEditor
            projectId={project.id}
            rules={project.settings.allowBreakingRules}
          />
        </div>
      </Section>

      <Section
        id="manifests"
        title="Manifests"
        description="Files found on the default branch at the last check."
      >
        <ManifestsTable manifests={project.manifests} lastScannedAt={project.lastScannedAt} />
      </Section>

      <section
        className="rounded-lg border border-destructive/40 p-4 sm:p-5"
        aria-labelledby="danger-title"
      >
        <h2 id="danger-title" className="font-medium text-destructive">
          Danger zone
        </h2>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            Stop checking {project.fullName}. RepoPulse stops managing its pull requests; open ones
            stay on GitHub.
          </p>
          <RemoveProjectButton
            projectId={project.id}
            fullName={project.fullName}
            redirectTo={backHref}
          />
        </div>
      </section>
    </div>
  );
};

export default DependencyProjectPage;
