# syntax=docker/dockerfile:1
# Build from the monorepo root:
#   docker build -f apps/worker/Dockerfile --target migrator -t repopulse-migrator .
#   docker build -f apps/worker/Dockerfile -t repopulse-worker .        # runner (default)
FROM node:26-alpine AS base
RUN apk add --no-cache libc6-compat openssl
RUN npm install -g --no-audit --no-fund pnpm@12.23.0 turbo@2.11.13
WORKDIR /app

# ---- Stage 1: prune the monorepo down to @repopulse/worker and its workspace deps
FROM base AS pruner
COPY . .
RUN turbo prune @repopulse/worker --docker

# ---- Stage 2: install deps (cached on lockfile/package.json) and build
FROM base AS installer
COPY --from=pruner /app/out/json/ .
COPY --from=pruner /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
# turbo prune preserves the `allowBuilds` block in out/json/pnpm-workspace.yaml,
# so Prisma's install scripts run (pnpm blocks build scripts otherwise) and the
# linux-musl schema engine used by `prisma migrate deploy` is downloaded.
# `--filter @repopulse/worker...` skips root devDependencies (oxlint, vitest, react-doctor, etc.).
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @repopulse/worker...
COPY --from=pruner /app/out/full/ .
# `build` depends on `^db:generate`, so `prisma generate` runs here on Alpine and
# writes the Prisma 7 client (Rust-free, wasm query compiler) into packages/db/src/generated.
# Sharing `id=turbo-alpine` across web/worker/deps-worker reuses compiled @repopulse/* packages.
RUN --mount=type=cache,id=turbo-alpine,target=/app/.turbo/cache \
    turbo run build --filter=@repopulse/worker \
 && pnpm --filter @repopulse/db deploy --prod --legacy /prod/migrator \
 && cp packages/db/prisma.config.ts /prod/migrator/prisma.config.ts \
 && pnpm --filter @repopulse/worker deploy --prod --legacy /prod/worker \
 && cp -r apps/worker/dist /prod/worker/dist

# ---- Target: one-off database migrator (exits 0 once migrations are applied)
FROM node:26-alpine AS migrator
RUN apk add --no-cache libc6-compat openssl
WORKDIR /app
ENV NODE_ENV=production
COPY --from=installer /prod/migrator ./
USER node
CMD ["sh", "-c", "node node_modules/prisma/build/index.js migrate deploy --config prisma.config.ts && node dist/bootstrap-app-role.js"]

# ---- Target: production worker runtime (default: last stage)
FROM node:26-alpine AS runner
RUN apk add --no-cache libc6-compat openssl
WORKDIR /app
ENV NODE_ENV=production \
    HEALTH_PORT=3001
COPY --from=installer /prod/worker ./
USER node
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:${HEALTH_PORT:-3001}/health >/dev/null || exit 1
CMD ["node", "dist/index.js"]
