import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { NextConfig } from "next";

const monorepoRoot = path.join(import.meta.dirname, "../..");

// Local dev: share the monorepo-root .env (Next only reads apps/web/.env* itself).
// Variables already set in the environment win. Never loaded in production.
const rootEnvFile = path.join(monorepoRoot, ".env");
if (process.env.NODE_ENV !== "production" && existsSync(rootEnvFile)) {
  process.loadEnvFile(rootEnvFile);
}

// The app version shown in the sidebar: `version` in apps/web/package.json, bumped with each release.
const pkgJson: unknown = JSON.parse(
  readFileSync(new URL("package.json", import.meta.url), "utf-8"),
);
const appVersion =
  typeof pkgJson === "object" &&
  pkgJson !== null &&
  "version" in pkgJson &&
  typeof pkgJson.version === "string"
    ? pkgJson.version
    : "0.0.0";

const nextConfig: NextConfig = {
  // Inlined into server and client bundles at build time.
  env: { APP_VERSION: appVersion },
  output: "standalone",
  images: { unoptimized: true },
  outputFileTracingExcludes: {
    "*": ["**/sharp/**", "**/@img/**"],
  },
  reactCompiler: true,
  typedRoutes: true,
  // Production Docker/Coolify builds set SKIP_TYPECHECK=1 to avoid repeating `tsc`
  // (already enforced by `pnpm verify` and CI). Local and CI builds still typecheck.
  typescript: {
    ignoreBuildErrors: process.env.SKIP_TYPECHECK === "1",
  },
  // Trace from the monorepo root so pnpm-symlinked workspace packages
  // (e.g. @repopulse/db) and their deps are copied into .next/standalone.
  outputFileTracingRoot: monorepoRoot,
  // Prisma 7 needs no tracing workaround: there is no native query engine, the
  // generated client is compiled into @repopulse/db/dist, and the wasm query
  // compiler ships as base64 JS inside @prisma/client/runtime (traced normally).
  poweredByHeader: false,
  // Loaded with Node's require at runtime instead of bundled: BullMQ lazily require()s optional
  // backends (`pg`, `@valkey/valkey-glide`) that a bundler would try, and fail, to resolve.
  serverExternalPackages: ["bullmq", "ioredis"],
  // Instance settings moved from Settings to the admin panel in 0.7.1.
  // oxlint-disable-next-line eslint/require-await -- NextConfig.redirects requires a Promise return.
  async redirects() {
    return [
      { source: "/settings/access", destination: "/admin/access", permanent: false },
      { source: "/settings/email", destination: "/admin/email", permanent: false },
    ];
  },
  // oxlint-disable-next-line eslint/require-await -- NextConfig.headers requires a Promise return.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
