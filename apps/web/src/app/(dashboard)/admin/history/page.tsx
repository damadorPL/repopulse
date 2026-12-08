import type { Metadata } from "next";

import { BackfillSettingsForm } from "@/components/admin/backfill-settings-form";
import { GitHubQuotaCard } from "@/components/admin/github-quota-card";
import { PollSettingsForm } from "@/components/admin/poll-settings-form";
import { getBackfillSettingsView, getReapplyCandidates } from "@/server/backfill-settings";
import { getPollSettingsView } from "@/server/poll-settings";
import { getGitHubQuotaView } from "@/server/queries/github-quota";
import { requireSuperAdmin } from "@/server/session";

export const metadata: Metadata = { title: "Polling & history · Admin · RepoPulse" };

const AdminHistoryPage = async () => {
  const admin = await requireSuperAdmin();
  const [settings, pollSettings] = await Promise.all([
    getBackfillSettingsView(),
    getPollSettingsView(),
  ]);
  const byKey = new Map(settings.map((s) => [s.key, s.value]));
  const defaultTarget = byKey.get("defaultTarget") ?? 0;
  const minQuota = byKey.get("minQuota") ?? 0;

  const [candidates, quotaResult] = await Promise.all([
    getReapplyCandidates(defaultTarget),
    getGitHubQuotaView(admin),
  ]);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">Polling &amp; history</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          How often RepoPulse rechecks repositories and how many older GitHub Releases it imports,
          automatically and through “Load older releases”. Leave a field empty to use the
          environment variable or the built-in default. Changes apply without a restart.
        </p>
      </div>

      <GitHubQuotaCard initialQuota={quotaResult} minQuota={minQuota} />

      <PollSettingsForm settings={pollSettings} />

      <BackfillSettingsForm settings={settings} candidates={candidates} />

      <p className="text-xs text-muted-foreground">
        Git tags (“Releases + tags”) and commits of watched files and folders have no history
        import: each poll reads the newest 20 tags and the newest 10 commits per watched path.
      </p>
    </div>
  );
};

export default AdminHistoryPage;
