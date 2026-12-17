import { describe, expect, it, vi } from "vitest";

import { MAX_MANIFEST_BYTES } from "@repopulse/deps";

import {
  analyzeProject,
  capDependencies,
  createSnapshotReader,
  lookupRegistries,
  parseIgnoreRules,
  planAnalysis,
} from "./analysis.js";
import { processDepsScan } from "./processors/deps-scan.processor.js";
import { processDepsUpdate } from "./processors/deps-update.processor.js";
import { createFakeGitHub } from "./testing/fake-github.js";
import { createFakePrisma, seed } from "./testing/fake-prisma.js";
import { fakeAccess, fakeQueues, fakeRegistry, job, NOW, version } from "./testing/fixtures.js";

const readFixtureFile = (files: Record<string, string>, path: string): string => {
  const content = files[path];
  if (content === undefined) {
    throw new Error(`Missing fixture file ${path}`);
  }
  return content;
};

const analyze = async (files: Record<string, string>, manifestPaths: string[] = []) => {
  const entries = Object.entries(files).map(([path, text]) => ({
    path,
    type: "blob" as const,
    sha: path,
    size: Buffer.byteLength(text),
  }));
  const readBlobs = vi.fn(async (refs: { path: string; sha: string }[]) =>
    refs.map(({ path, sha }) => {
      const content = readFixtureFile(files, path);
      return {
        path,
        sha,
        size: Buffer.byteLength(content),
        content,
        oversize: false,
      };
    }),
  );
  const reader = createSnapshotReader(entries, readBlobs);
  return await analyzeProject({ entries, manifestPaths, reader });
};

const npmManifest = (dependencies: Record<string, string>) => JSON.stringify({ dependencies });
const supported = (analysis: Awaited<ReturnType<typeof analyze>>) =>
  Object.fromEntries(
    analysis.manifests.flatMap((manifest) =>
      manifest.dependencies.map(({ dependency }) => [dependency.name, dependency.supported]),
    ),
  );

describe("registry/source safety in shared dependency analysis", () => {
  it("blocks a private default registry before public lookups, even without a lockfile", async () => {
    const analysis = await analyze({
      "package.json": npmManifest({ internal: "1.0.0" }),
      ".npmrc": "registry=https://private.example/npm/\n",
    });
    expect(supported(analysis)).toStrictEqual({ internal: false });
    expect(analysis.manifests.at(0)?.detected.lockfilePath).toBeNull();
    const registry = fakeRegistry({ "NPM:internal": [version("1.0.0"), version("1.1.0")] });
    const lookups = await lookupRegistries(
      analysis.manifests.flatMap((m) =>
        m.dependencies
          .filter((d) => d.dependency.supported)
          .map((d) => ({ ecosystem: d.ecosystem, name: d.dependency.name })),
      ),
      registry,
    );
    const planned = planAnalysis(
      analysis.manifests,
      lookups,
      {
        maxUpdateLevel: "MINOR",
        includePrereleases: false,
        minReleaseAgeDays: 3,
        rangeStrategy: "BUMP",
        ignoreRules: [],
      },
      new Map(),
      NOW,
    );
    expect(registry).not.toHaveBeenCalled();
    expect(planned.at(0)?.selection.status).toBe("UNSUPPORTED_SOURCE");
  });

  it("applies scoped registries without disabling unrelated public dependencies", async () => {
    expect(
      supported(
        await analyze({
          "package.json": npmManifest({
            "@private/pkg": "1.0.0",
            "@public/pkg": "1.0.0",
            react: "1.0.0",
          }),
          ".npmrc":
            "registry=https://registry.npmjs.org/\n@private:registry=https://private.example/\n@public:registry=https://registry.npmjs.org/\n",
        }),
      ),
    ).toStrictEqual({ "@private/pkg": false, "@public/pkg": true, react: true });
  });

  it("inherits ancestor config and honors nearer default and scoped overrides", async () => {
    expect(
      supported(
        await analyze({
          ".npmrc":
            "registry=https://private.example/\n@private:registry=https://private.example/\n",
          "apps/client/.npmrc":
            "registry=https://registry.npmjs.org/\n@private:registry=https://registry.npmjs.org/\n",
          "apps/client/package.json": npmManifest({ "@private/pkg": "1.0.0", react: "1.0.0" }),
          "apps/server/package.json": npmManifest({ internal: "1.0.0" }),
        }),
      ),
    ).toStrictEqual({ "@private/pkg": true, react: true, internal: false });
  });

  it("lets an explicit public scope override a private default", async () => {
    expect(
      supported(
        await analyze({
          "package.json": npmManifest({ "@public/pkg": "1.0.0", internal: "1.0.0" }),
          ".npmrc":
            "registry=https://private.example/\n@public:registry=https://registry.npmjs.org/\n",
        }),
      ),
    ).toStrictEqual({ "@public/pkg": true, internal: false });
  });

  it("inherits a private default while allowing a nearer public scope in the same format", async () => {
    expect(
      supported(
        await analyze({
          ".npmrc": "registry=https://private.example/\n",
          "app/.npmrc": "@public:registry=https://registry.npmjs.org/\n",
          "app/package.json": npmManifest({ "@public/pkg": "1.0.0", internal: "1.0.0" }),
        }),
      ),
    ).toStrictEqual({ "@public/pkg": true, internal: false });
  });

  it.each([
    [".yarnrc.yml", "npmRegistryServer: https://private.example/\n"],
    ["bunfig.toml", '[install]\nregistry="https://private.example/"\n'],
  ])("does not let public .npmrc override a private %s registry", async (path, config) => {
    expect(
      supported(
        await analyze({
          "package.json": npmManifest({ internal: "1.0.0" }),
          [path]: config,
          ".npmrc": "registry=https://registry.npmjs.org/\n",
        }),
      ),
    ).toStrictEqual({ internal: false });
  });

  it.each([
    [".yarnrc.yml", "npmScopes:\n  private:\n    npmRegistryServer: https://private.example/\n"],
    ["bunfig.toml", '[install.scopes]\nprivate = "https://private.example/"\n'],
    ["pnpm-workspace.yaml", 'registries:\n  "@private": https://private.example/\n'],
  ])("checks scoped settings in %s", async (path, config) => {
    expect(
      supported(
        await analyze({
          "package.json": npmManifest({ "@private/pkg": "1.0.0", react: "1.0.0" }),
          [path]: config,
        }),
      ),
    ).toStrictEqual({ "@private/pkg": false, react: true });
  });

  it("fails closed for an existing oversized registry config", async () => {
    const analysis = await analyze({
      "package.json": npmManifest({ internal: "1.0.0" }),
      ".npmrc": " ".repeat(1024 * 1024 + 1),
    });
    expect(supported(analysis)).toStrictEqual({ internal: false });
  });

  it("rejects a registry path on the public host and unresolved variables", async () => {
    // oxlint-disable-next-line eslint/no-template-curly-in-string -- Literal .npmrc env var fixture
    for (const registry of ["https://registry.npmjs.org/private/", "${PRIVATE_REGISTRY}"]) {
      expect(
        supported(
          await analyze({
            "package.json": npmManifest({ internal: "1.0.0" }),
            ".npmrc": `registry=${registry}\n`,
          }),
        ),
      ).toStrictEqual({ internal: false });
    }
  });

  it.each([
    ["pip.conf", "[global]\nextra-index-url=https://private.example/simple\n"],
    ["uv.toml", '[[index]]\nurl="https://private.example/simple"\n'],
    ["poetry.toml", '[repositories.private]\nurl="https://private.example/simple"\n'],
  ])("blocks Python packages affected by ancestor %s", async (path, config) => {
    expect(
      supported(await analyze({ [path]: config, "app/requirements.txt": "internal==1.0.0\n" })),
    ).toStrictEqual({
      internal: false,
    });
  });

  it("accepts the explicit public PyPI default index", async () => {
    expect(
      supported(
        await analyze({
          "uv.toml": 'index-url="https://pypi.org/simple/"\n',
          "requirements.txt": "requests==1.0.0\n",
        }),
      ),
    ).toStrictEqual({ requests: true });
  });

  it("blocks only uv packages mapped to an explicit private index or repository source", async () => {
    const pyproject = `[project]\ndependencies=["internal==1.0.0", "requests==1.0.0", "from-git==1.0.0"]\n[[tool.uv.index]]\nname="private"\nurl="https://private.example/simple"\nexplicit=true\n[tool.uv.sources]\ninternal={index="private"}\nfrom-git={git="https://github.com/acme/internal"}\n`;
    expect(supported(await analyze({ "pyproject.toml": pyproject }))).toStrictEqual({
      internal: false,
      requests: true,
      "from-git": false,
    });
  });

  it("blocks Python dependencies when a primary Poetry source is private", async () => {
    expect(
      supported(
        await analyze({
          "pyproject.toml":
            '[tool.poetry.dependencies]\ninternal="1.0.0"\n[[tool.poetry.source]]\nname="private"\nurl="https://private.example/simple"\npriority="primary"\n',
        }),
      ),
    ).toStrictEqual({ internal: false });
  });

  it("applies custom extra indexes from included constraints to all requirements", async () => {
    expect(
      supported(
        await analyze({
          "requirements.txt": "-c constraints.txt\ninternal==1.0.0\n",
          "constraints.txt": "--extra-index-url https://private.example/simple\n",
        }),
      ),
    ).toStrictEqual({ internal: false });
  });
});

describe("registry safety at processor boundaries", () => {
  it("stores unsupported rows without looking private package names up publicly", async () => {
    const prisma = createFakePrisma();
    seed(prisma);
    const github = createFakeGitHub({
      files: {
        "package.json": npmManifest({ internal: "1.0.0" }),
        ".npmrc": "registry=https://private.example/\n",
      },
    });
    const registry = fakeRegistry({ "NPM:internal": [version("1.0.0"), version("1.1.0")] });
    await processDepsScan(job({ projectId: "p1", trigger: "schedule" }), {
      prisma: prisma as never,
      ...fakeQueues(),
      access: fakeAccess(github),
      github: github.api,
      registry,
      lockfileRegeneration: false,
      now: () => NOW,
    });
    expect(registry).not.toHaveBeenCalled();
    expect(prisma.dependencyUpdate.rows).toStrictEqual([
      expect.objectContaining({
        name: "internal",
        status: "UNSUPPORTED_SOURCE",
        targetVersion: null,
      }),
    ]);
  });

  it("rechecks registry config before manifest-only PRs, including stale previously-outdated rows", async () => {
    const prisma = createFakePrisma();
    seed(prisma, { project: { updateMode: "MANUAL_PR", lastScannedAt: NOW } });
    prisma.dependencyPrOwner.rows.push({ githubRepoId: 42n, projectId: "p1" });
    prisma.dependencyManifest.rows.push({
      id: "m1",
      projectId: "p1",
      path: "package.json",
      packageManager: "NONE",
      ecosystem: "NPM",
      lockfilePath: null,
    });
    prisma.dependencyUpdate.rows.push({
      id: "d1",
      projectId: "p1",
      manifestId: "m1",
      name: "internal",
      kind: "PROD",
      group: "",
      declared: "1.0.0",
      currentVersion: "1.0.0",
      targetVersion: "1.1.0",
      status: "OUTDATED",
      level: "MINOR",
    });
    const github = createFakeGitHub({
      files: {
        "package.json": npmManifest({ internal: "1.0.0" }),
        ".npmrc": "registry=https://private.example/\n",
      },
    });
    const queues = fakeQueues();
    const registry = fakeRegistry({ "NPM:internal": [version("1.0.0"), version("1.1.0")] });
    await processDepsUpdate(job({ projectId: "p1", groupKey: "all", trigger: "manual" }), {
      prisma: prisma as never,
      redis: queues.redis,
      updateQueue: queues.updateQueue,
      notifyQueue: queues.notifyQueue,
      access: fakeAccess(github, { installed: true }),
      github: github.api,
      registry,
      sandbox: null,
      appBaseUrl: "https://pulse.example.com",
      now: () => NOW,
    });
    expect(registry).not.toHaveBeenCalled();
    expect(github.state.calls.filter((call) => call.startsWith("commitFiles"))).toStrictEqual([]);
    expect(github.prs).toStrictEqual([]);
  });
});

describe("snapshot reader, lockCache, truncated trees, capDependencies, and parseIgnoreRules", () => {
  it("createSnapshotReader skips oversized or non-blob entries and resolves blob SHAs", async () => {
    const entries = [
      { path: "package.json", type: "blob" as const, sha: "sha-pkg", size: 20 },
      { path: "huge.json", type: "blob" as const, sha: "sha-huge", size: MAX_MANIFEST_BYTES + 10 },
      { path: "dir", type: "tree" as const, sha: "sha-dir", size: null },
    ];
    const readBlobs = vi.fn(async (refs: { path: string; sha: string }[]) =>
      refs.map((r) => ({
        path: r.path,
        sha: r.sha,
        size: 15,
        content: '{"name":"demo"}',
        oversize: false,
      })),
    );
    const reader = createSnapshotReader(entries, readBlobs);
    expect(reader.sha("package.json")).toBe("sha-pkg");
    expect(reader.sha("dir")).toBeNull();
    await expect(reader.read("huge.json")).resolves.toBeNull();
    await expect(reader.read("missing.json")).resolves.toBeNull();
    expect(reader.downloaded).toBe(0);
  });

  it("createSnapshotReader memoizes reads and uses blobCache across readers", async () => {
    const entries = [{ path: "package.json", type: "blob" as const, sha: "sha-pkg", size: 20 }];
    const readBlobs = vi.fn(async (refs: { path: string; sha: string }[]) =>
      refs.map((r) => ({
        path: r.path,
        sha: r.sha,
        size: 15,
        content: '{"name":"demo"}',
        oversize: false,
      })),
    );
    const cacheStore = new Map<string, string>();
    const blobCache = {
      get: vi.fn(async (sha: string) => cacheStore.get(sha) ?? null),
      set: vi.fn(async (sha: string, text: string) => {
        cacheStore.set(sha, text);
      }),
    };

    const reader = createSnapshotReader(entries, readBlobs, blobCache);
    const firstRead = await reader.read("package.json");
    const secondRead = await reader.read("package.json");
    expect([firstRead, secondRead]).toStrictEqual(['{"name":"demo"}', '{"name":"demo"}']);
    expect(reader.downloaded).toBe(1);
    expect(readBlobs).toHaveBeenCalledOnce();
    expect(blobCache.set).toHaveBeenCalledWith("sha-pkg", '{"name":"demo"}');
  });

  it("hits blobCache without calling readBlobs on a second reader", async () => {
    const entries = [{ path: "package.json", type: "blob" as const, sha: "sha-pkg", size: 20 }];
    const readBlobs = vi.fn(async (refs: { path: string; sha: string }[]) =>
      refs.map((r) => ({
        path: r.path,
        sha: r.sha,
        size: 15,
        content: '{"name":"demo"}',
        oversize: false,
      })),
    );
    const cacheStore = new Map<string, string>();
    const blobCache = {
      get: vi.fn(async (sha: string) => cacheStore.get(sha) ?? null),
      set: vi.fn(async (sha: string, text: string) => {
        cacheStore.set(sha, text);
      }),
    };
    const reader1 = createSnapshotReader(entries, readBlobs, blobCache);
    await reader1.read("package.json");
    const reader2 = createSnapshotReader(entries, readBlobs, blobCache);
    await expect(reader2.read("package.json")).resolves.toBe('{"name":"demo"}');
    expect(reader2.downloaded).toBe(0);
  });

  const setupLockCacheTest = () => {
    const lockJson = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { a: "^1.0.0", b: "^2.0.0" } },
        "node_modules/a": { version: "1.2.0" },
        "node_modules/b": { version: "2.1.0" },
      },
    });
    const files: Record<string, string> = {
      "package.json": npmManifest({ a: "^1.0.0", b: "^2.0.0" }),
      "package-lock.json": lockJson,
    };
    const entries = Object.entries(files).map(([path, text]) => ({
      path,
      type: "blob" as const,
      sha: `sha-${path}`,
      size: text.length,
    }));
    const readBlobs = vi.fn(async (refs: { path: string; sha: string }[]) =>
      refs.map(({ path, sha }) => {
        const content = readFixtureFile(files, path);
        return { path, sha, size: content.length, content, oversize: false };
      }),
    );
    const lockStore = new Map<
      string,
      { versions: Map<string, string>; formatVersion: string | null; warnings: string[] }
    >();
    const lockCache = {
      get: vi.fn(async (k: string) => lockStore.get(k) ?? null),
      set: vi.fn(
        async (
          k: string,
          v: { versions: Map<string, string>; formatVersion: string | null; warnings: string[] },
        ) => {
          lockStore.set(k, v);
        },
      ),
    };
    return { entries, readBlobs, lockCache };
  };

  it("analyzeProject records truncated tree warning and uses lockCache", async () => {
    const { entries, readBlobs, lockCache } = setupLockCacheTest();

    const reader1 = createSnapshotReader(entries, readBlobs);
    const analysis1 = await analyzeProject({
      entries,
      manifestPaths: [],
      reader: reader1,
      lockCache,
      truncated: true,
    });
    expect(analysis1.warnings).toContain(
      "The repository tree is too large: only part of it was searched for manifests",
    );
    expect(lockCache.set).toHaveBeenCalledOnce();
    expect(
      analysis1.manifests.at(0)?.dependencies.map((d) => [d.dependency.name, d.currentVersion]),
    ).toStrictEqual([
      ["a", "1.2.0"],
      ["b", "2.1.0"],
    ]);

    // Second run serves lockfile versions from lockCache without downloading package-lock.json
    const reader2 = createSnapshotReader(entries, readBlobs);
    await analyzeProject({ entries, manifestPaths: [], reader: reader2, lockCache });
    // Only package.json downloaded
    expect(reader2.downloaded).toBe(1);
  });

  it("capDependencies and parseIgnoreRules handle bounds", async () => {
    const { entries, readBlobs, lockCache } = setupLockCacheTest();
    const analysis1 = await analyzeProject({
      entries,
      manifestPaths: [],
      reader: createSnapshotReader(entries, readBlobs),
      lockCache,
    });

    const capped = capDependencies(analysis1, 1);
    expect(capped.manifests.at(0)?.dependencies).toHaveLength(1);
    expect(
      capped.warnings.some((w) => w.includes("2 dependencies found; only the first 1 are checked")),
    ).toBeTruthy();

    expect(parseIgnoreRules([{ name: "react", versions: ">=19" }])).toStrictEqual([
      { name: "react", versions: ">=19" },
    ]);
    expect(parseIgnoreRules("corrupt")).toStrictEqual([]);
  });

  it("analyzes multi-document pnpm-lock.yaml cleanly and does not cache lockfile reads with warnings", async () => {
    const multiDocPnpmLock = [
      "---",
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    configDependencies: {}",
      "    packageManagerDependencies:",
      "      pnpm:",
      "        specifier: 12.16.1",
      "        version: 12.16.1",
      "---",
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    devDependencies:",
      "      typescript:",
      "        specifier: 7.0.2",
      "        version: 7.0.2",
      "  apps/web:",
      "    dependencies:",
      "      react:",
      "        specifier: 19.0.0",
      "        version: 19.0.0",
      "",
    ].join("\n");

    const okFiles: Record<string, string> = {
      "package.json": JSON.stringify({
        packageManager: "pnpm@12.16.1",
        devDependencies: { typescript: "7.0.2" },
      }),
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
      "apps/web/package.json": JSON.stringify({ dependencies: { react: "19.0.0" } }),
      "pnpm-lock.yaml": multiDocPnpmLock,
    };
    const okEntries = Object.entries(okFiles).map(([path, text]) => ({
      path,
      type: "blob" as const,
      sha: `sha-${path}`,
      size: text.length,
    }));
    const okReader = createSnapshotReader(okEntries, async (refs) =>
      refs.map(({ path, sha }) => {
        const content = readFixtureFile(okFiles, path);
        return { path, sha, size: content.length, content, oversize: false };
      }),
    );
    const lockStore = new Map<
      string,
      { versions: Map<string, string>; formatVersion: string | null; warnings: string[] }
    >();
    const lockCache = {
      get: vi.fn(async (k: string) => lockStore.get(k) ?? null),
      set: vi.fn(
        async (
          k: string,
          v: { versions: Map<string, string>; formatVersion: string | null; warnings: string[] },
        ) => {
          lockStore.set(k, v);
        },
      ),
    };

    const okAnalysis = await analyzeProject({
      entries: okEntries,
      manifestPaths: [],
      reader: okReader,
      lockCache,
    });
    expect(
      okAnalysis.manifests.map((m) => [
        m.detected.path,
        m.lockfileFormatVersion,
        m.warnings,
        m.dependencies.map((d) => [d.dependency.name, d.currentVersion]),
      ]),
    ).toStrictEqual([
      ["apps/web/package.json", "9.0", [], [["react", "19.0.0"]]],
      ["package.json", "9.0", [], [["typescript", "7.0.2"]]],
    ]);
    expect(lockCache.set).toHaveBeenCalledTimes(2);

    // Unparsable lockfile emits warning and is NOT cached in lockCache
    lockCache.set.mockClear();
    const badFiles: Record<string, string> = {
      "package.json": npmManifest({ a: "^1.0.0" }),
      "package-lock.json": "{not json",
    };
    const badEntries = Object.entries(badFiles).map(([path, text]) => ({
      path,
      type: "blob" as const,
      sha: `bad-${path}`,
      size: text.length,
    }));
    const badReader = createSnapshotReader(badEntries, async (refs) =>
      refs.map(({ path, sha }) => {
        const content = readFixtureFile(badFiles, path);
        return { path, sha, size: content.length, content, oversize: false };
      }),
    );
    const badAnalysis = await analyzeProject({
      entries: badEntries,
      manifestPaths: [],
      reader: badReader,
      lockCache,
    });
    expect(badAnalysis.manifests.at(0)?.warnings[0]).toMatch(/could not be parsed/u);
    expect(lockCache.set).not.toHaveBeenCalled();
  });

  it("uses BlobCache getMany/setMany in createSnapshotReader", async () => {
    const entries = [
      { path: "a.json", type: "blob" as const, sha: "sha-a", size: 10 },
      { path: "b.json", type: "blob" as const, sha: "sha-b", size: 10 },
    ];
    const readBlobs = vi.fn(async (refs: { path: string; sha: string }[]) =>
      refs.map((r) => ({ path: r.path, sha: r.sha, size: 2, content: "{}", oversize: false })),
    );
    const blobCache = {
      get: vi.fn(async () => null),
      set: vi.fn<() => Promise<void>>().mockResolvedValue(),
      getMany: vi.fn(async () => new Map([["sha-a", '{"name":"a"}']])),
      setMany: vi.fn<() => Promise<void>>().mockResolvedValue(),
    };
    const reader = createSnapshotReader(entries, readBlobs, blobCache);
    const out = await reader.readMany(["a.json", "b.json"]);
    expect(blobCache.getMany).toHaveBeenCalledWith(["sha-a", "sha-b"]);
    expect(readBlobs).toHaveBeenCalledOnce();
    expect(readBlobs.mock.calls.at(0)?.[0]).toStrictEqual([
      { path: "b.json", sha: "sha-b", size: 10 },
    ]);
    expect(blobCache.setMany).toHaveBeenCalledWith([{ sha: "sha-b", text: "{}" }]);
    expect(out).toStrictEqual(
      new Map([
        ["a.json", '{"name":"a"}'],
        ["b.json", "{}"],
      ]),
    );
  });

  it("analyzes pnpm-workspace.yaml catalogs, omits resolved catalog: refs from package.json, and enforces registry policy", async () => {
    const pnpmLock = [
      "lockfileVersion: '9.0'",
      "catalogs:",
      "  default:",
      "    zod:",
      "      specifier: ^3.23.0",
      "      version: 3.23.8",
      "    react:",
      "      specifier: ^18.2.0",
      "      version: 18.2.0",
      "  react19:",
      "    react:",
      "      specifier: ^19.0.0",
      "      version: 19.0.0",
      "importers:",
      "  .:",
      "    devDependencies:",
      "      zod:",
      "        specifier: 'catalog:'",
      "        version: 3.23.8",
      "  apps/web:",
      "    dependencies:",
      "      react:",
      "        specifier: 'catalog:react19'",
      "        version: 19.0.0",
      "      lodash:",
      "        specifier: ^4.17.21",
      "        version: 4.17.21",
      "",
    ].join("\n");
    const files: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "root",
        packageManager: "pnpm@9.12.0",
        devDependencies: { zod: "catalog:" },
      }),
      "pnpm-workspace.yaml": [
        "packages:",
        "  - 'apps/*'",
        "catalog:",
        "  zod: ^3.23.0",
        "  react: ^18.2.0",
        "catalogs:",
        "  react19:",
        "    react: ^19.0.0",
        "",
      ].join("\n"),
      "apps/web/package.json": JSON.stringify({
        dependencies: {
          react: "catalog:react19",
          lodash: "^4.17.21",
          missingPkg: "catalog:missing",
        },
      }),
      "pnpm-lock.yaml": pnpmLock,
    };
    const entries = Object.entries(files).map(([path, text]) => ({
      path,
      type: "blob" as const,
      sha: `sha-${path}`,
      size: text.length,
    }));
    const reader = createSnapshotReader(entries, async (refs) =>
      refs.map(({ path, sha }) => {
        const content = readFixtureFile(files, path);
        return { path, sha, size: content.length, content, oversize: false };
      }),
    );

    const analysis = await analyzeProject({ entries, manifestPaths: [], reader });
    const byPath = new Map(analysis.manifests.map((m) => [m.detected.path, m]));
    expect(byPath.get("package.json")?.dependencies).toStrictEqual([]);
    expect(
      byPath
        .get("apps/web/package.json")
        ?.dependencies.map((d) => [d.dependency.name, d.dependency.supported]),
    ).toStrictEqual([
      ["lodash", true],
      ["missingPkg", false],
    ]);
    expect(
      byPath
        .get("pnpm-workspace.yaml")
        ?.dependencies.map((d) => [d.dependency.name, d.dependency.group, d.currentVersion]),
    ).toStrictEqual([
      ["zod", "catalog", "3.23.8"],
      ["react", "catalog", "18.2.0"],
      ["react", "catalog:react19", "19.0.0"],
    ]);

    // Explicit manifestPaths excluding pnpm-workspace.yaml keeps catalog: as UNSUPPORTED_SOURCE.
    const explicit = await analyzeProject({
      entries,
      manifestPaths: ["apps/web/package.json"],
      reader,
    });
    expect(
      explicit.manifests[0]?.dependencies.map((d) => [
        d.dependency.name,
        d.dependency.declared,
        d.dependency.supported,
      ]),
    ).toStrictEqual([
      ["react", "catalog:react19", false],
      ["lodash", "^4.17.21", true],
      ["missingPkg", "catalog:missing", false],
    ]);

    // Custom registry in pnpm-workspace.yaml fails closed on catalog dependencies too.
    const privateFiles = {
      ...files,
      "pnpm-workspace.yaml": `${files["pnpm-workspace.yaml"]}registry: https://npm.acme.dev/\n`,
    };
    const privateEntries = Object.entries(privateFiles).map(([path, text]) => ({
      path,
      type: "blob" as const,
      sha: `priv-${path}`,
      size: text.length,
    }));
    const privateReader = createSnapshotReader(privateEntries, async (refs) =>
      refs.map(({ path, sha }) => {
        const content = readFixtureFile(privateFiles, path);
        return { path, sha, size: content.length, content, oversize: false };
      }),
    );
    const privateAnalysis = await analyzeProject({
      entries: privateEntries,
      manifestPaths: [],
      reader: privateReader,
    });
    const privateCatalog = privateAnalysis.manifests.find(
      (m) => m.detected.path === "pnpm-workspace.yaml",
    );
    expect(privateCatalog?.dependencies.every((d) => !d.dependency.supported)).toBeTruthy();
  });

  it("assigns NPM ecosystem to RUN npm install -g dependencies inside a Dockerfile", async () => {
    const analysis = await analyze({
      Dockerfile: [
        "FROM node:26-trixie-slim AS base",
        "RUN npm install -g --no-audit --no-fund pnpm@12.29.0 turbo@2.11.15",
        "",
      ].join("\n"),
    });
    const manifest = analysis.manifests.find((m) => m.detected.path === "Dockerfile");
    expect(manifest?.detected.ecosystem).toBe("DOCKER");
    expect(
      manifest?.dependencies.map((d) => ({
        name: d.dependency.name,
        ecosystem: d.ecosystem,
        declared: d.dependency.declared,
      })),
    ).toStrictEqual([
      { name: "node", ecosystem: "DOCKER", declared: "26-trixie-slim" },
      { name: "pnpm", ecosystem: "NPM", declared: "12.29.0" },
      { name: "turbo", ecosystem: "NPM", declared: "2.11.15" },
    ]);
  });
});
