# syntax=docker/dockerfile:1
# Unified multi-target Alpine Dockerfile for RepoPulse runtime services and database migrator.
# Build from the monorepo root:
#   docker build -f deploy/alpine/Dockerfile --target migrator -t repopulse-migrator .
#   docker build -f deploy/alpine/Dockerfile --target worker -t repopulse-worker .
#   docker build -f deploy/alpine/Dockerfile --target deps-worker -t repopulse-deps-worker .
#   docker build -f deploy/alpine/Dockerfile --target web -t repopulse-web .

FROM node:26-alpine AS base
RUN apk add --no-cache libc6-compat openssl
RUN npm install -g --no-audit --no-fund pnpm@12.26.0 turbo@2.11.13
ENV PNPM_CONFIG_TRUST_LOCKFILE=true \
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false \
    TURBO_TELEMETRY_DISABLED=1 \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

# ---- Stage 1: install shared workspace dependencies once across all Alpine targets
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/db/package.json packages/db/package.json
COPY packages/deps/package.json packages/deps/package.json
COPY packages/github/package.json packages/github/package.json
COPY packages/notifications/package.json packages/notifications/package.json
COPY packages/queue/package.json packages/queue/package.json
COPY packages/tsconfig/package.json packages/tsconfig/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/deps-worker/package.json apps/deps-worker/package.json
COPY apps/deps-sandbox/package.json apps/deps-sandbox/package.json
# Install dependencies for web, worker, and deps-worker together (skipping root devDependencies
# like oxlint and vitest, while keeping packages/db devDependencies such as prisma CLI for migrator).
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    pnpm install --frozen-lockfile --trust-lockfile \
      --filter @repopulse/web... \
      --filter @repopulse/worker... \
      --filter @repopulse/deps-worker...

# ---- Stage 2: compile shared packages once (including `prisma generate`)
FROM deps AS build-packages
COPY turbo.json ./
COPY packages/ packages/
RUN --mount=type=cache,id=repopulse-turbo-alpine,target=/app/.turbo/cache,sharing=locked \
    turbo run build --filter=./packages/*

# ---- Stage 3a: prepare migrator bundle (prod @repopulse/db + prisma CLI only, omitting vitest/typescript)
FROM build-packages AS build-migrator
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    node -e 'const fs=require("node:fs"),p="packages/db/package.json",pkg=JSON.parse(fs.readFileSync(p,"utf8"));pkg.devDependencies={prisma:pkg.devDependencies.prisma};fs.writeFileSync(p,JSON.stringify(pkg,null,2)+"\n");' \
 && pnpm --filter @repopulse/db deploy --legacy --prefer-offline --trust-lockfile /prod/migrator \
 && cp packages/db/prisma.config.ts /prod/migrator/prisma.config.ts

# ---- Stage 3b: build and deploy worker production bundle (no prisma CLI)
FROM build-packages AS build-worker
COPY apps/worker/ apps/worker/
RUN --mount=type=cache,id=repopulse-turbo-alpine,target=/app/.turbo/cache,sharing=locked \
    --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    turbo run build --filter=@repopulse/worker --only \
 && pnpm --filter @repopulse/worker deploy --prod --legacy --prefer-offline --trust-lockfile /prod/worker \
 && cp -r apps/worker/dist /prod/worker/dist

# ---- Stage 3c: build and deploy deps-worker production bundle (no prisma CLI)
FROM build-packages AS build-deps-worker
COPY apps/deps-worker/ apps/deps-worker/
RUN --mount=type=cache,id=repopulse-turbo-alpine,target=/app/.turbo/cache,sharing=locked \
    --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    turbo run build --filter=@repopulse/deps-worker --only \
 && pnpm --filter @repopulse/deps-worker deploy --prod --legacy --prefer-offline --trust-lockfile /prod/deps-worker \
 && cp -r apps/deps-worker/dist /prod/deps-worker/dist

# ---- Stage 3d: build web Next.js standalone bundle
FROM build-packages AS build-web
ENV SKIP_TYPECHECK=1 \
    NODE_OPTIONS=--max-old-space-size=2048
COPY apps/web/ apps/web/
RUN --mount=type=cache,id=repopulse-turbo-alpine,target=/app/.turbo/cache,sharing=locked \
    --mount=type=cache,id=repopulse-nextjs,target=/app/apps/web/.next/cache \
    turbo run build --filter=@repopulse/web --only

# ---- Shared minimal Alpine runtime base
FROM node:26-alpine AS runtime-base
RUN apk add --no-cache libc6-compat openssl
WORKDIR /app
ENV NODE_ENV=production

# ---- Target: one-off database migrator (exits 0 once migrations are applied)
FROM runtime-base AS migrator
COPY --from=build-migrator /prod/migrator ./
USER node
CMD ["sh", "-c", "node node_modules/prisma/build/index.js migrate deploy --config prisma.config.ts && node dist/bootstrap-app-role.js"]

# ---- Target: production worker runtime
FROM runtime-base AS worker
ENV HEALTH_PORT=3001
COPY --from=build-worker /prod/worker ./
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:${HEALTH_PORT:-3001}/health >/dev/null || exit 1
CMD ["node", "dist/index.js"]

# ---- Target: production deps-worker runtime
FROM runtime-base AS deps-worker
ENV DEPS_HEALTH_PORT=3002
COPY --from=build-deps-worker /prod/deps-worker ./
USER node
EXPOSE 3002
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:${DEPS_HEALTH_PORT:-3002}/health >/dev/null || exit 1
CMD ["node", "dist/index.js"]

# ---- Target: production web runtime
FROM runtime-base AS web
# HOSTNAME="::" (not 0.0.0.0): busybox wget resolves `localhost` to ::1 first, so an
# IPv4-only bind makes `wget http://localhost:3000/api/health` fail with "connection
# refused". "::" listens dual-stack (IPv4 + IPv6), and Node falls back to 0.0.0.0
# automatically when IPv6 is disabled in the container.
ENV PORT=3000 \
    HOSTNAME="::" \
    NEXT_TELEMETRY_DISABLED=1
RUN addgroup --system --gid 1001 nodejs \
 && adduser --system --uid 1001 --ingroup nodejs nextjs
# Standalone output is rooted at the monorepo root (outputFileTracingRoot), so the
# server entrypoint lands at apps/web/server.js alongside a pruned node_modules.
COPY --from=build-web --chown=nextjs:nodejs /app/apps/web/.next/standalone ./
COPY --from=build-web --chown=nextjs:nodejs /app/apps/web/.next/static ./apps/web/.next/static
USER nextjs
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:3000/api/health >/dev/null || exit 1
CMD ["node", "apps/web/server.js"]
