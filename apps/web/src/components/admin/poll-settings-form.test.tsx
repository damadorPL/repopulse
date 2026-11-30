import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { PollSettingsView } from "@/server/poll-settings";

import { PollSettingsForm } from "./poll-settings-form";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("@/server/actions/poll-settings", () => ({
  savePollSettingsAction: vi.fn(),
}));

const baseSettings: PollSettingsView = {
  intervalMinutes: 30,
  overrideMinutes: null,
  source: "default",
  fallbackCron: "*/30 * * * *",
  fallbackMinutes: 30,
  fallbackSource: "default",
  fallbackCronInferred: true,
  min: 5,
  max: 1440,
};

describe(PollSettingsForm, () => {
  it("renders default schedule without Custom badge", () => {
    const html = renderToStaticMarkup(<PollSettingsForm settings={baseSettings} />);

    expect(html).toContain("Default recheck interval");
    expect(html).toContain("Active: every 30 minutes");
    expect(html).toContain("Empty = default 30 minutes (*/30 * * * *)");
    expect(html).not.toContain("Custom");
  });

  it("renders quick presets", () => {
    const html = renderToStaticMarkup(<PollSettingsForm settings={baseSettings} />);

    expect(html).toContain("15 min");
    expect(html).toContain("24 hours");
  });

  it("renders Custom badge and current value when admin override is active", () => {
    const html = renderToStaticMarkup(
      <PollSettingsForm
        settings={{
          ...baseSettings,
          intervalMinutes: 60,
          overrideMinutes: 60,
          source: "admin",
        }}
      />,
    );

    expect(html).toContain("Custom");
    expect(html).toContain("Active: every 1 hour");
    expect(html).toContain('value="60"');
  });

  it("shows POLL_INTERVAL_CRON fallback when configured via environment", () => {
    const html = renderToStaticMarkup(
      <PollSettingsForm
        settings={{
          ...baseSettings,
          intervalMinutes: 15,
          source: "env",
          fallbackCron: "*/15 * * * *",
          fallbackMinutes: 15,
          fallbackSource: "env",
        }}
      />,
    );

    expect(html).toContain("Empty = POLL_INTERVAL_CRON (*/15 * * * *)");
  });
});
