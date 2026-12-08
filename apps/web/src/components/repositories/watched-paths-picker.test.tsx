import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { isExpandedCombobox, rootLabel } from "@/lib/repo-paths";

import { WatchedPathsPicker } from "./watched-paths-picker";

vi.mock("@/server/actions/repositories", () => ({ listRepositoryPathsAction: vi.fn() }));

const noop = () => {};

describe(WatchedPathsPicker, () => {
  it("renders chips, an accessible combobox and the path counter", () => {
    const html = renderToStaticMarkup(
      <WatchedPathsPicker
        id="paths"
        repo={null}
        paths={["CHANGELOG.md", "packages/cli"]}
        onPathsChange={noop}
        draft=""
        onDraftChange={noop}
      />,
    );
    expect(html).toContain('aria-label="Stop watching CHANGELOG.md"');
    expect(html).toContain('aria-label="Stop watching packages/cli"');
    expect(html).toMatch(
      /<input[^>]*role="combobox"[^>]*id="paths"|<input[^>]*id="paths"[^>]*role="combobox"/u,
    );
    expect(html).toContain("2/10");
    expect(html).toContain("Enter the repository to browse its files.");
  });

  it("shows the loading state for a repository and a parent error", () => {
    const html = renderToStaticMarkup(
      <WatchedPathsPicker
        id="paths"
        repo="acme/widget"
        paths={[]}
        onPathsChange={noop}
        draft=""
        onDraftChange={noop}
        error="Enter at least one file or folder path."
      />,
    );
    expect(html).toContain("Loading files…");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Enter at least one file or folder path.");
  });
});

describe(isExpandedCombobox, () => {
  const element = (attributes: Record<string, string>) =>
    ({ getAttribute: (name: string) => attributes[name] ?? null }) as unknown as EventTarget;

  it("matches only an expanded combobox", () => {
    expect(isExpandedCombobox(element({ role: "combobox", "aria-expanded": "true" }))).toBeTruthy();
    expect(isExpandedCombobox(element({ role: "combobox", "aria-expanded": "false" }))).toBeFalsy();
    expect(isExpandedCombobox(element({ role: "button", "aria-expanded": "true" }))).toBeFalsy();
    expect(isExpandedCombobox(null)).toBeFalsy();
  });
});

describe(rootLabel, () => {
  it.each<[string | null, string]>([
    [null, "root"],
    ["acme/widget", "widget"],
    ["https://github.com/acme/widget", "widget"],
    ["https://www.github.com/acme/widget/releases", "widget"],
    ["github.com/acme/widget", "widget"],
    ["git@github.com:acme/widget", "widget"],
  ])("extracts %s -> %s", (input, expected) => {
    expect(rootLabel(input)).toBe(expected);
  });
});
