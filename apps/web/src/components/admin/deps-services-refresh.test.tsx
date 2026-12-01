import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { DepsServicesRefresh } from "./deps-services-refresh";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

describe(DepsServicesRefresh, () => {
  it("renders a manual refresh button for service healthchecks", () => {
    const html = renderToStaticMarkup(<DepsServicesRefresh workerRunning />);

    expect(html).toContain("Refresh");
    expect(html).toContain('aria-label="Refresh service healthchecks"');
  });
});
