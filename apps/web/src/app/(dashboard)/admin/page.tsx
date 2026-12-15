import {
  BotIcon,
  ChevronRightIcon,
  MailIcon,
  PackageIcon,
  RotateCcwClockIcon,
  UsersIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Metadata, Route } from "next";
import Link from "next/link";

import { loadAdminSettingsSnapshot, prisma } from "@repopulse/db";
import type { AdminSettingsSnapshot } from "@repopulse/db";
import { applyBackfillOverrides, readBackfillConfig, resolvePollSchedule } from "@repopulse/queue";
import type { PollSchedule } from "@repopulse/queue";

import { AppVersionLink } from "@/components/layout/app-version-link";
import { getMemberCount } from "@/server/queries/access";
import { requireSuperAdmin } from "@/server/session";

export const metadata: Metadata = { title: "Admin · RepoPulse" };

const numberFormat = new Intl.NumberFormat("en");

const SectionCard = ({
  href,
  icon: Icon,
  title,
  status,
  details,
}: {
  href: Route;
  icon: LucideIcon;
  title: string;
  status: string;
  details: string;
}) => (
  <li>
    <Link
      href={href}
      className="group flex h-full items-start gap-3 rounded-lg border bg-card p-4 transition-colors hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-hidden"
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary text-secondary-foreground">
        <Icon className="size-4" aria-hidden />
      </span>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-sm">{status}</span>
        <span className="text-xs text-muted-foreground">{details}</span>
      </span>
      <ChevronRightIcon
        className="mt-1 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
        aria-hidden
      />
    </Link>
  </li>
);

const formatPollInterval = (schedule: PollSchedule): string => {
  if (schedule.kind === "cron" && !schedule.inferredFromCron) {
    return `cron ${schedule.pattern}`;
  }
  const minutes = schedule.intervalMinutes;
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `every ${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `every ${numberFormat.format(minutes)} min`;
};

const formatHistoryStatus = (
  schedule: PollSchedule,
  defaultTarget: number,
  maxAgeDays: number,
): string => {
  const ageSuffix = maxAgeDays > 0 ? `, up to ${numberFormat.format(maxAgeDays)} days back` : "";
  return `Rechecks ${formatPollInterval(schedule)} · ${numberFormat.format(defaultTarget)} releases on add${ageSuffix}`;
};

const formatHistoryDetails = (customCount: number): string => {
  if (customCount === 0) {
    return "From the environment or defaults; nothing customized yet.";
  }
  const noun = customCount === 1 ? "setting" : "settings";
  return `${customCount} custom ${noun}; the rest from the environment or defaults.`;
};

const formatGitHubAppsStatus = (githubApps: AdminSettingsSnapshot["githubApps"]): string => {
  if (githubApps.count === 0) {
    return "Not set up";
  }
  if (githubApps.count === 1) {
    const app = githubApps.apps[0]!;
    const ownerSuffix = app.owner !== null && app.owner.length > 0 ? ` (owner: ${app.owner})` : "";
    return `${app.slug}${ownerSuffix}`;
  }
  const preview = githubApps.apps
    .slice(0, 3)
    .map((app) => app.slug)
    .join(", ");
  const ellipsis = githubApps.count > 3 ? ", …" : "";
  return `${numberFormat.format(githubApps.count)} apps: ${preview}${ellipsis}`;
};

const AdminOverviewPage = async () => {
  await requireSuperAdmin();

  const [settings, pendingInvites, memberCount, repositoryCount] = await Promise.all([
    loadAdminSettingsSnapshot(prisma),
    prisma.invite.count({ where: { usedAt: null, expiresAt: { gt: new Date() } } }),
    getMemberCount(),
    prisma.repository.count({ where: { subscriptions: { some: {} } } }),
  ]);
  const {
    publicRegistration,
    smtp,
    backfillOverrides,
    pollIntervalMinutes,
    githubApps,
    depsEnabled,
  } = settings;
  const backfill = applyBackfillOverrides(readBackfillConfig(), backfillOverrides);
  const pollSchedule = resolvePollSchedule(process.env, pollIntervalMinutes);
  const customCount =
    Object.values(backfillOverrides).filter((v) => v !== null).length +
    (pollIntervalMinutes === null ? 0 : 1);
  const maxAge = backfill.maxAgeDays;
  const smtpEnabled = Boolean(smtp.host);

  return (
    <div className="space-y-6">
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {[
          { label: "Members", value: memberCount },
          { label: "Tracked repositories", value: repositoryCount },
          { label: "Pending invites", value: pendingInvites },
        ].map((stat) => (
          <div key={stat.label} className="rounded-lg border bg-card px-4 py-3">
            <dt className="text-xs text-muted-foreground">{stat.label}</dt>
            <dd className="mt-1 text-2xl font-semibold tabular-nums">
              {numberFormat.format(stat.value)}
            </dd>
          </div>
        ))}
      </dl>

      <ul className="grid gap-3 sm:grid-cols-2">
        <SectionCard
          href="/admin/access"
          icon={UsersIcon}
          title="Access"
          status={publicRegistration ? "Public registration is on" : "Invite-only"}
          details="Who can create an account, and invite links."
        />
        <SectionCard
          href="/admin/email"
          icon={MailIcon}
          title="Email (SMTP)"
          status={
            smtpEnabled
              ? `Sending through ${smtp.host}:${smtp.port}`
              : "Not set up: email notifications are off"
          }
          details="The SMTP server email notifications go through."
        />
        <SectionCard
          href="/admin/history"
          icon={RotateCcwClockIcon}
          title="Polling & history"
          status={formatHistoryStatus(pollSchedule, backfill.defaultTarget, maxAge)}
          details={formatHistoryDetails(customCount)}
        />
        <SectionCard
          href="/admin/github-app"
          icon={BotIcon}
          title="GitHub Apps"
          status={formatGitHubAppsStatus(githubApps)}
          details="Let Dependencies open update pull requests and read private repositories."
        />
        <SectionCard
          href="/admin/dependencies"
          icon={PackageIcon}
          title="Dependencies"
          status={depsEnabled ? "Dependency checks are on" : "Dependency checks are off"}
          details="Outdated npm, Bun and PyPI dependencies in members' own repositories, and the services that check them."
        />
      </ul>

      <AppVersionLink className="text-xs" />
    </div>
  );
};

export default AdminOverviewPage;
