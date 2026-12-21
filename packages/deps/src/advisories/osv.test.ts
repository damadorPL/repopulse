import { describe, expect, it, vi } from "vitest";

import { createMemoryRegistryCache } from "../registries/cache.js";
import { osvPackageKey, queryOsvAdvisories } from "./osv.js";

describe("queryOsvAdvisories", () => {
  it("batches queries, fetches vuln details, extracts fixedVersion, and caches results", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/querybatch")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              results: [{ vulns: [{ id: "GHSA-test-0001" }] }, {}],
            }),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith("/vulns/GHSA-test-0001")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "GHSA-test-0001",
              aliases: ["CVE-2026-1234"],
              summary: "SQL injection in mysql2",
              database_specific: { severity: "HIGH" },
              references: [
                { type: "ADVISORY", url: "https://github.com/advisories/GHSA-test-0001" },
              ],
              affected: [
                {
                  package: { ecosystem: "npm", name: "mysql2" },
                  ranges: [
                    {
                      type: "SEMVER",
                      events: [{ introduced: "0" }, { fixed: "3.25.0" }],
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response("Not found", { status: 404 }));
    });

    const cache = createMemoryRegistryCache(() => 1000);
    const result = await queryOsvAdvisories(
      [
        { ecosystem: "NPM", name: "mysql2", version: "3.24.6" },
        { ecosystem: "PYPI", name: "requests", version: "2.32.3" },
        { ecosystem: "DOCKER", name: "node", version: "26" },
      ],
      { fetch: fetchMock, cache, now: () => 1000 },
    );

    expect(result.warnings).toStrictEqual([]);
    const advisories = result.byPackage.get(osvPackageKey("NPM", "mysql2", "3.24.6"));
    expect(advisories).toStrictEqual([
      {
        advisoryId: "GHSA-test-0001",
        aliases: ["CVE-2026-1234"],
        severity: "HIGH",
        cvssScore: null,
        summary: "SQL injection in mysql2",
        advisoryUrl: "https://github.com/advisories/GHSA-test-0001",
        fixedVersion: "3.25.0",
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Second call should hit cache with 0 network calls.
    const cachedResult = await queryOsvAdvisories(
      [{ ecosystem: "NPM", name: "mysql2", version: "3.24.6" }],
      { fetch: fetchMock, cache, now: () => 1000 },
    );
    expect(cachedResult.byPackage.get(osvPackageKey("NPM", "mysql2", "3.24.6"))).toStrictEqual(
      advisories,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("soft-fails with warnings when OSV.dev returns an HTTP error", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response("Service Unavailable", { status: 503 })),
    );
    const result = await queryOsvAdvisories(
      [{ ecosystem: "NPM", name: "lodash", version: "4.17.20" }],
      { fetch: fetchMock },
    );
    expect(result.byPackage.size).toBe(0);
    expect(result.warnings).toStrictEqual(["OSV.dev batch query failed (HTTP 503)"]);
  });
});
