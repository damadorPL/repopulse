import { describe, expect, it } from "vitest";

import { detectManifests, resolveManifestGroups } from "../detect.js";
import { selectTarget } from "../plan.js";
import { rewriteDockerCompose } from "../rewrite/docker-compose.js";
import { rewriteDockerfile } from "../rewrite/dockerfile.js";
import { rewriteGitHubWorkflow } from "../rewrite/github-actions.js";
import { parseDockerCompose } from "./docker-compose.js";
import { parseDockerfile } from "./dockerfile.js";
import { parseGitHubWorkflow } from "./github-actions.js";

describe("parseDockerfile & rewriteDockerfile", () => {
  it("parses literal FROM tags and ARG-substituted FROM tags, skipping scratch and stage aliases", () => {
    const text = [
      "ARG UV_VERSION=0.13.15",
      "FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv-bin",
      "FROM node:26-alpine AS base",
      "FROM base AS runner",
      "FROM scratch",
      "FROM alpine:latest",
      "FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv-copy",
    ].join("\n");

    const parsed = parseDockerfile(text, "apps/deps-sandbox/Dockerfile");
    expect(parsed.dependencies).toHaveLength(3);
    expect(parsed.dependencies[0]).toMatchObject({
      name: "ghcr.io/astral-sh/uv",
      declared: "0.13.15",
      supported: true,
      rangeSyntax: "docker",
    });
    expect(parsed.dependencies[1]).toMatchObject({
      name: "node",
      declared: "26-alpine",
      supported: true,
    });
    expect(parsed.dependencies[2]).toMatchObject({
      name: "alpine",
      declared: "latest",
      supported: false,
    });

    const rewritten = rewriteDockerfile(
      text,
      [
        {
          name: "ghcr.io/astral-sh/uv",
          kind: "PROD",
          group: "uv-bin",
          from: "0.13.15",
          to: "0.13.17",
        },
        {
          name: "node",
          kind: "PROD",
          group: "base",
          from: "26-alpine",
          to: "27-alpine",
        },
      ],
      "apps/deps-sandbox/Dockerfile",
    );
    expect(rewritten).toContain("ARG UV_VERSION=0.13.17");
    expect(rewritten).toContain("FROM node:27-alpine AS base");
  });
});

describe("parseDockerCompose & rewriteDockerCompose", () => {
  it("parses and rewrites service image tags", () => {
    const text = [
      "services:",
      "  postgres:",
      "    image: postgres:19-alpine",
      "  redis:",
      "    image: redis:8.6-alpine",
      "  custom:",
      "    image: ghcr.io/org/app:${APP_TAG}",
    ].join("\n");

    const parsed = parseDockerCompose(text, "docker-compose.yml");
    expect(parsed.dependencies).toHaveLength(3);
    expect(parsed.dependencies[0]).toMatchObject({
      name: "postgres",
      group: "postgres",
      declared: "19-alpine",
      supported: true,
    });
    expect(parsed.dependencies[2]).toMatchObject({
      supported: false,
    });

    const rewritten = rewriteDockerCompose(
      text,
      [{ name: "postgres", kind: "PROD", group: "postgres", from: "19-alpine", to: "20-alpine" }],
      "docker-compose.yml",
    );
    expect(rewritten).toContain("image: postgres:20-alpine");
  });
});

describe("parseGitHubWorkflow & rewriteGitHubWorkflow", () => {
  it("parses and rewrites uses: owner/repo@ref entries", () => {
    const text = [
      "jobs:",
      "  verify:",
      "    steps:",
      "      - uses: actions/checkout@v6",
      "      - uses: pnpm/action-setup@v5",
      "      - uses: ./local-action",
      "      - uses: actions/setup-node@0123456789abcdef0123456789abcdef01234567",
    ].join("\n");

    const parsed = parseGitHubWorkflow(text, ".github/workflows/ci.yml");
    expect(parsed.dependencies).toHaveLength(3);
    expect(parsed.dependencies[0]).toMatchObject({
      name: "actions/checkout",
      group: "verify",
      declared: "v6",
      supported: true,
      rangeSyntax: "github-actions",
    });
    expect(parsed.dependencies[2]).toMatchObject({
      name: "actions/setup-node",
      supported: false,
    });

    const rewritten = rewriteGitHubWorkflow(
      text,
      [{ name: "actions/checkout", kind: "PROD", group: "verify", from: "v6", to: "v7" }],
      ".github/workflows/ci.yml",
    );
    expect(rewritten).toContain("- uses: actions/checkout@v7");
  });
});

describe("detection & planning for DOCKER and GITHUB_ACTIONS", () => {
  it("detects Dockerfiles, Compose files, and GitHub workflows", () => {
    const tree = [
      { path: "apps/deps-sandbox/Dockerfile", type: "blob" as const, sha: "a", size: 10 },
      { path: "docker-compose.coolify.yml", type: "blob" as const, sha: "b", size: 10 },
      { path: ".github/workflows/ci.yml", type: "blob" as const, sha: "c", size: 10 },
    ];
    const detection = detectManifests(tree);
    expect(detection.candidates.map((c) => [c.path, c.ecosystem])).toStrictEqual([
      [".github/workflows/ci.yml", "GITHUB_ACTIONS"],
      ["apps/deps-sandbox/Dockerfile", "DOCKER"],
      ["docker-compose.coolify.yml", "DOCKER"],
    ]);
    const resolved = resolveManifestGroups(detection, {
      "apps/deps-sandbox/Dockerfile": "FROM node:26-alpine\n",
      "docker-compose.coolify.yml": "services:\n  db:\n    image: postgres:19-alpine\n",
      ".github/workflows/ci.yml": "jobs:\n  test:\n    steps:\n      - uses: actions/checkout@v6\n",
    });
    expect(resolved.manifests).toHaveLength(3);
    expect(
      resolved.manifests.every((m) => m.lockfilePath === null && m.packageManager === "NONE"),
    ).toBe(true);
  });

  it("plans compatible DOCKER variant and GITHUB_ACTIONS precision updates", () => {
    const policy = {
      maxUpdateLevel: "MAJOR" as const,
      minReleaseAgeDays: 0,
      includePrereleases: false,
      rangeStrategy: "BUMP" as const,
      ignoreRules: [],
    };
    const dockerResult = selectTarget(
      [
        {
          version: "19-alpine",
          publishedAt: null,
          deprecated: false,
          yanked: false,
          requiresPython: null,
          sha256: [],
        },
        {
          version: "20-alpine",
          publishedAt: null,
          deprecated: false,
          yanked: false,
          requiresPython: null,
          sha256: [],
        },
        {
          version: "21-bookworm",
          publishedAt: null,
          deprecated: false,
          yanked: false,
          requiresPython: null,
          sha256: [],
        },
      ],
      {
        name: "postgres",
        kind: "PROD",
        ecosystem: "DOCKER",
        declared: "19-alpine",
        rangeSyntax: "docker",
        currentVersion: null,
        supported: true,
      },
      policy,
      new Date(),
    );
    expect(dockerResult).toMatchObject({
      status: "OUTDATED",
      targetVersion: "20-alpine",
      newDeclared: "20-alpine",
    });

    const actionResult = selectTarget(
      [
        {
          version: "v6",
          publishedAt: null,
          deprecated: false,
          yanked: false,
          requiresPython: null,
          sha256: [],
        },
        {
          version: "v6.1.0",
          publishedAt: null,
          deprecated: false,
          yanked: false,
          requiresPython: null,
          sha256: [],
        },
        {
          version: "v7",
          publishedAt: null,
          deprecated: false,
          yanked: false,
          requiresPython: null,
          sha256: [],
        },
      ],
      {
        name: "actions/checkout",
        kind: "PROD",
        ecosystem: "GITHUB_ACTIONS",
        declared: "v6",
        rangeSyntax: "github-actions",
        currentVersion: null,
        supported: true,
      },
      policy,
      new Date(),
    );
    expect(actionResult).toMatchObject({
      status: "OUTDATED",
      targetVersion: "v7",
      newDeclared: "v7",
    });
  });

  it("parses and rewrites RUN npm install -g packages in Dockerfiles", () => {
    const dockerfile = [
      "FROM node:26-trixie-slim AS base",
      "RUN npm install -g --no-audit --no-fund pnpm@12.29.0 turbo@2.11.15",
      "RUN apt-get update && npm i --global \\",
      "    @scope/cli@^1.2.0 \\",
      "    corepack \\",
      "    eslint@latest",
      "",
    ].join("\n");

    const parsed = parseDockerfile(dockerfile, "Dockerfile");
    expect(
      parsed.dependencies.map((d) => ({
        ecosystem: d.ecosystem ?? "DOCKER",
        name: d.name,
        group: d.group,
        declared: d.declared,
        rangeSyntax: d.rangeSyntax,
        supported: d.supported,
      })),
    ).toStrictEqual([
      {
        ecosystem: "DOCKER",
        name: "node",
        group: "base",
        declared: "26-trixie-slim",
        rangeSyntax: "docker",
        supported: true,
      },
      {
        ecosystem: "NPM",
        name: "pnpm",
        group: "npm-global",
        declared: "12.29.0",
        rangeSyntax: "npm",
        supported: true,
      },
      {
        ecosystem: "NPM",
        name: "turbo",
        group: "npm-global",
        declared: "2.11.15",
        rangeSyntax: "npm",
        supported: true,
      },
      {
        ecosystem: "NPM",
        name: "@scope/cli",
        group: "npm-global",
        declared: "^1.2.0",
        rangeSyntax: "npm",
        supported: true,
      },
      {
        ecosystem: "NPM",
        name: "eslint",
        group: "npm-global",
        declared: "latest",
        rangeSyntax: "npm",
        supported: false,
      },
    ]);

    const rewritten = rewriteDockerfile(
      dockerfile,
      [
        { name: "pnpm", kind: "PROD", group: "npm-global", from: "12.29.0", to: "12.30.0" },
        { name: "turbo", kind: "PROD", group: "npm-global", from: "2.11.15", to: "2.12.0" },
        { name: "@scope/cli", kind: "PROD", group: "npm-global", from: "^1.2.0", to: "^1.3.0" },
      ],
      "Dockerfile",
    );
    expect(rewritten).toBe(
      [
        "FROM node:26-trixie-slim AS base",
        "RUN npm install -g --no-audit --no-fund pnpm@12.30.0 turbo@2.12.0",
        "RUN apt-get update && npm i --global \\",
        "    @scope/cli@^1.3.0 \\",
        "    corepack \\",
        "    eslint@latest",
        "",
      ].join("\n"),
    );
  });
});
