import { describe, expect, it } from "vitest";

import {
  applyRepoListFilters,
  hasActiveRepoListFilters,
  parseRepoListFilters,
  repoListHref,
  repoListHrefFrom,
  repositorySettingsHref,
} from "./repo-list-filters";
import type { RepoListFilters, RepoListRow } from "./repo-list-filters";

const day = (n: number) => new Date(Date.UTC(2026, 9, n));

type RowExtra = Partial<Omit<RepoListRow, "repository">> & {
  repository?: Partial<RepoListRow["repository"]>;
};

const row = (fullName: string, extra: RowExtra = {}): RepoListRow => {
  const { repository, ...rest } = extra;
  return {
    isPinned: false,
    trackPaths: false,
    watchedPaths: [],
    subscribedAt: day(1),
    latestActivityAt: null,
    note: null,
    currentVersion: null,
    tags: [],
    ...rest,
    repository: {
      id: fullName,
      fullName,
      description: null,
      starsCount: 0,
      lastPolledAt: null,
      pollStatus: "IDLE",
      ...repository,
    },
  };
};

const filters = (extra: Partial<RepoListFilters> = {}): RepoListFilters => ({
  sort: "name",
  statuses: [],
  ...extra,
});
const names = (rows: RepoListRow[]) => rows.map((r) => r.repository.fullName);

describe("parseRepoListFilters / repoListHref", () => {
  it("defaults to name order with nothing else", () => {
    expect(parseRepoListFilters({})).toStrictEqual({
      q: undefined,
      sort: "name",
      tagSlug: undefined,
      statuses: [],
    });
    expect(repoListHref(parseRepoListFilters({}))).toBe("/repositories");
  });

  it("round-trips search, sort, tag and statuses", () => {
    const parsed = parseRepoListFilters(
      new URLSearchParams("q=next&sort=-added&tag=frontend&status=pinned,unread"),
    );
    expect(parsed).toStrictEqual({
      q: "next",
      sort: "-added",
      tagSlug: "frontend",
      statuses: ["unread", "pinned"],
    });
    expect(repoListHref(parsed)).toBe(
      "/repositories?q=next&sort=-added&tag=frontend&status=unread%2Cpinned",
    );
    expect(
      parseRepoListFilters(new URL(`http://x${repoListHref(parsed)}`).searchParams),
    ).toStrictEqual(parsed);
  });

  it("ignores unknown sorts, statuses and unsafe tag slugs, and caps the query", () => {
    const parsed = parseRepoListFilters({
      sort: "bogus",
      status: "nope,error,error",
      tag: "../x",
      q: "a".repeat(500),
    });
    expect(parsed.sort).toBe("name");
    expect(parsed.statuses).toStrictEqual(["error"]);
    expect(parsed.tagSlug).toBeUndefined();
    expect(parsed.q).toHaveLength(200);
  });

  it("reads the first value of repeated params", () => {
    expect(parseRepoListFilters({ q: ["one", "two"] }).q).toBe("one");
  });

  it("hasActiveRepoListFilters ignores the sort", () => {
    expect(hasActiveRepoListFilters(filters({ sort: "stars" }))).toBeFalsy();
    expect(hasActiveRepoListFilters(filters({ q: "x" }))).toBeTruthy();
    expect(hasActiveRepoListFilters(filters({ statuses: ["pinned"] }))).toBeTruthy();
  });
});

describe("repositorySettingsHref / repoListHrefFrom", () => {
  it("links to the settings page and carries the list state in ?from=", () => {
    expect(repositorySettingsHref("vercel/next.js")).toBe("/repositories/vercel/next.js");
    expect(repositorySettingsHref("vercel/next.js", filters())).toBe(
      "/repositories/vercel/next.js",
    );
    expect(repositorySettingsHref("vercel/next.js", filters({ q: "next", sort: "stars" }))).toBe(
      "/repositories/vercel/next.js?from=q%3Dnext%26sort%3Dstars",
    );
    expect(repositorySettingsHref("vercel/next.js", undefined, "my-version")).toBe(
      "/repositories/vercel/next.js#my-version",
    );
    expect(repositorySettingsHref("vercel/next.js", filters({ q: "next" }), "my-version")).toBe(
      "/repositories/vercel/next.js?from=q%3Dnext#my-version",
    );
  });

  it("returns to the list with the same filters, and only to the list", () => {
    expect(repoListHrefFrom("q=next&sort=stars")).toBe("/repositories?q=next&sort=stars");
    expect(repoListHrefFrom(undefined)).toBe("/repositories");
    expect(repoListHrefFrom("https://evil.example/")).toBe("/repositories");
    expect(repoListHrefFrom(["sort=unread", "sort=stars"])).toBe("/repositories?sort=unread");
  });
});

describe(applyRepoListFilters, () => {
  const unread = new Map([
    ["acme/api", 3],
    ["acme/web", 1],
  ]);
  const rows = [
    row("acme/web", {
      subscribedAt: day(5),
      latestActivityAt: day(9),
      repository: { starsCount: 50, lastPolledAt: day(2) },
    }),
    row("acme/api", {
      subscribedAt: day(1),
      latestActivityAt: day(3),
      tags: [{ name: "Backend", slug: "backend" }],
      repository: {
        description: "The public REST API",
        starsCount: 10,
        lastPolledAt: day(4),
        pollStatus: "ERROR",
      },
    }),
    row("vercel/next.js", {
      subscribedAt: day(3),
      trackPaths: true,
      watchedPaths: ["packages/next/src"],
      note: "Blocked on v16 because of the router",
      currentVersion: "v15.4.0",
      tags: [{ name: "Frontend", slug: "frontend" }],
      repository: { starsCount: 120_000 },
    }),
    row("zeta/tool", { subscribedAt: day(4) }),
  ];

  it("sorts by name by default and keeps the input intact", () => {
    expect(names(applyRepoListFilters(rows, filters(), unread))).toStrictEqual([
      "acme/api",
      "acme/web",
      "vercel/next.js",
      "zeta/tool",
    ]);
    expect(names(rows)[0]).toBe("acme/web");
  });

  it("supports every sort", () => {
    const sorted = (sort: RepoListFilters["sort"]) =>
      names(applyRepoListFilters(rows, filters({ sort }), unread));
    expect(sorted("-name")).toStrictEqual(["zeta/tool", "vercel/next.js", "acme/web", "acme/api"]);
    expect(sorted("added")).toStrictEqual(["acme/api", "vercel/next.js", "zeta/tool", "acme/web"]);
    expect(sorted("-added")).toStrictEqual(["acme/web", "zeta/tool", "vercel/next.js", "acme/api"]);
    expect(sorted("stars")).toStrictEqual(["vercel/next.js", "acme/web", "acme/api", "zeta/tool"]);
    // Ties (no unread) fall back to the name.
    expect(sorted("unread")).toStrictEqual(["acme/api", "acme/web", "vercel/next.js", "zeta/tool"]);
  });

  it("sorts by latest update and last sync newest first, nulls last, ties by name", () => {
    expect(names(applyRepoListFilters(rows, filters({ sort: "updated" }), unread))).toStrictEqual([
      "acme/web",
      "acme/api",
      "vercel/next.js",
      "zeta/tool",
    ]);
    expect(names(applyRepoListFilters(rows, filters({ sort: "synced" }), unread))).toStrictEqual([
      "acme/api",
      "acme/web",
      "vercel/next.js",
      "zeta/tool",
    ]);
  });

  it("puts pinned repositories first within any sort", () => {
    const pinned = rows.map((r) =>
      r.repository.fullName === "zeta/tool" || r.repository.fullName === "acme/web"
        ? { ...r, isPinned: true }
        : r,
    );
    expect(names(applyRepoListFilters(pinned, filters(), unread))).toStrictEqual([
      "acme/web",
      "zeta/tool",
      "acme/api",
      "vercel/next.js",
    ]);
    expect(names(applyRepoListFilters(pinned, filters({ sort: "stars" }), unread))).toStrictEqual([
      "acme/web",
      "zeta/tool",
      "vercel/next.js",
      "acme/api",
    ]);
  });

  it("searches name, description and tags case-insensitively", () => {
    const search = (q: string) => names(applyRepoListFilters(rows, filters({ q }), unread));
    expect(search("ACME")).toStrictEqual(["acme/api", "acme/web"]);
    expect(search("rest api")).toStrictEqual(["acme/api"]);
    expect(search("backend")).toStrictEqual(["acme/api"]);
    expect(search("acme frontend")).toStrictEqual([]);
  });

  it("searches note, watched paths and current version, requiring every word", () => {
    const search = (q: string) => names(applyRepoListFilters(rows, filters({ q }), unread));
    expect(search("router")).toStrictEqual(["vercel/next.js"]);
    expect(search("packages/next")).toStrictEqual(["vercel/next.js"]);
    expect(search("v15.4.0")).toStrictEqual(["vercel/next.js"]);
  });

  it("filters by tag and status chips (AND)", () => {
    expect(
      names(applyRepoListFilters(rows, filters({ tagSlug: "frontend" }), unread)),
    ).toStrictEqual(["vercel/next.js"]);
    expect(
      names(applyRepoListFilters(rows, filters({ statuses: ["unread"] }), unread)),
    ).toStrictEqual(["acme/api", "acme/web"]);
    expect(
      names(applyRepoListFilters(rows, filters({ statuses: ["unread", "error"] }), unread)),
    ).toStrictEqual(["acme/api"]);
  });

  it("filters by paths, version and pinned status chips", () => {
    expect(
      names(applyRepoListFilters(rows, filters({ statuses: ["paths"] }), unread)),
    ).toStrictEqual(["vercel/next.js"]);
    expect(
      names(applyRepoListFilters(rows, filters({ statuses: ["version"] }), unread)),
    ).toStrictEqual(["vercel/next.js"]);
    expect(
      names(applyRepoListFilters(rows, filters({ statuses: ["pinned"] }), unread)),
    ).toStrictEqual([]);
  });
});
