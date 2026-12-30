# syntax=docker/dockerfile:1
# Unified multi-target Alpine Dockerfile for RepoPulse runtime services and database migrator.
# Build from the monorepo root:
#   docker build -f deploy/alpine/Dockerfile --target migrator -t repopulse-migrator .
#   docker build -f deploy/alpine/Dockerfile --target worker -t repopulse-worker .
#   docker build -f deploy/alpine/Dockerfile --target deps-worker -t repopulse-deps-worker .
#   docker build -f deploy/alpine/Dockerfile --target web -t repopulse-web .

FROM node:26-alpine AS base
RUN apk add --no-cache libc6-compat openssl
RUN npm install -g --no-audit --no-fund pnpm@12.31.0 turbo@2.11.18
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
RUN --mount=type=cache,id=repopulse-turbo-alpine-packages,target=/app/.turbo/cache,sharing=locked \
    turbo run build --filter=./packages/*

# ---- Stage 3a: prepare minimal migrator bundle (prod @repopulse/db + pruned prisma CLI, zero sources)
FROM build-packages AS build-migrator
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    pnpm --filter @repopulse/db exec tsc prisma.config.ts --ignoreConfig \
      --types node --module NodeNext --moduleResolution NodeNext --target ES2025 \
      --outDir /tmp --skipLibCheck --sourceMap false \
 && node -e 'const fs=require("node:fs"),p="packages/db/package.json",pkg=JSON.parse(fs.readFileSync(p,"utf8"));pkg.devDependencies={prisma:pkg.devDependencies.prisma};fs.writeFileSync(p,JSON.stringify(pkg,null,2)+"\n");' \
 && pnpm --filter @repopulse/db deploy --legacy --prefer-offline --trust-lockfile /prod/migrator \
 && cp /tmp/prisma.config.js /prod/migrator/prisma.config.js \
 && rm -rf /prod/migrator/src /prod/migrator/tsconfig*.json /prod/migrator/prisma.config.ts \
 && for dir in /prod/migrator/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime; do \
      [ -d "$dir" ] && find "$dir" -maxdepth 1 -type f \
        ! -name 'client.js' \
        ! -name 'client.mjs' \
        ! -name 'query_compiler_fast_bg.postgresql.mjs' \
        ! -name 'query_compiler_fast_bg.postgresql.wasm-base64.mjs' \
        -delete; \
    done \
 && rm -rf \
      /prod/migrator/node_modules/.pnpm/@prisma+studio-core@*/node_modules/@prisma/studio-core/dist/ui \
      /prod/migrator/node_modules/.pnpm/@prisma+studio-core@*/node_modules/@prisma/studio-core/dist/metafile-*.json \
      /prod/migrator/node_modules/.pnpm/@prisma+studio-core@*/node_modules/@prisma/studio-core/dist/data/pglite \
      /prod/migrator/node_modules/.pnpm/@prisma+studio-core@*/node_modules/@prisma/studio-core/dist/data/mysql-core \
      /prod/migrator/node_modules/.pnpm/@prisma+studio-core@*/node_modules/@prisma/studio-core/dist/data/postgres-core \
      /prod/migrator/node_modules/.pnpm/@prisma+studio-core@*/node_modules/@prisma/studio-core/dist/data/sqlite-core \
      /prod/migrator/node_modules/.pnpm/@prisma+studio-core@*/node_modules/@prisma/studio-core/dist/data/sqljs \
      /prod/migrator/node_modules/.pnpm/@prisma+query-plan-executor@* \
      /prod/migrator/node_modules/@prisma/query-plan-executor \
      /prod/migrator/node_modules/.pnpm/@prisma+dev@*/node_modules/@prisma/dev/dist/runtime-assets \
      /prod/migrator/node_modules/.pnpm/prisma@*/node_modules/prisma/build/studio.js \
      /prod/migrator/node_modules/.pnpm/prisma@*/node_modules/prisma/build/studio.css \
      /prod/migrator/node_modules/.pnpm/prisma@*/node_modules/prisma/build/query_compiler_* \
      /prod/migrator/node_modules/.pnpm/prisma@*/node_modules/prisma/build/xdg-open \
      /prod/migrator/node_modules/.pnpm/prisma@*/node_modules/prisma/build/completion.js \
 && find /prod/migrator -type f \( \
      -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \
      -o -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.cts' \
      -o -name '*.tsbuildinfo' -o -name '*.md' -o -name 'README*' \
      -o -name 'LICENSE*' -o -name 'LICENCE*' -o -name 'CHANGELOG*' \
      -o -name 'tsconfig*.json' \
    \) -delete

# ---- Stage 3b: build and deploy minimal worker production bundle
FROM build-packages AS build-worker
COPY apps/worker/ apps/worker/
RUN --mount=type=cache,id=repopulse-turbo-alpine-worker,target=/app/.turbo/cache,sharing=locked \
    --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    turbo run build --filter=@repopulse/worker --only \
 && pnpm --filter @repopulse/worker deploy --prod --legacy --prefer-offline --trust-lockfile /prod/worker \
 && rm -rf /prod/worker/dist \
 && cp -r apps/worker/dist /prod/worker/dist \
 && rm -rf \
      /prod/worker/src \
      /prod/worker/tsconfig*.json \
      /prod/worker/node_modules/@repopulse/*/src \
      /prod/worker/node_modules/@repopulse/db/prisma \
      /prod/worker/node_modules/.pnpm/@repopulse+*/node_modules/@repopulse/*/src \
      /prod/worker/node_modules/.pnpm/@repopulse+db@*/node_modules/@repopulse/db/prisma \
 && for dir in /prod/worker/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime; do \
      [ -d "$dir" ] && find "$dir" -maxdepth 1 -type f \
        ! -name 'client.js' \
        ! -name 'client.mjs' \
        ! -name 'query_compiler_fast_bg.postgresql.mjs' \
        ! -name 'query_compiler_fast_bg.postgresql.wasm-base64.mjs' \
        -delete; \
    done \
 && find /prod/worker -type f \( \
      -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \
      -o -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.cts' \
      -o -name '*.tsbuildinfo' -o -name '*.md' -o -name 'README*' \
      -o -name 'LICENSE*' -o -name 'LICENCE*' -o -name 'CHANGELOG*' \
      -o -name 'tsconfig*.json' \
    \) -delete

# ---- Stage 3c: build and deploy minimal deps-worker production bundle
FROM build-packages AS build-deps-worker
COPY apps/deps-worker/ apps/deps-worker/
RUN --mount=type=cache,id=repopulse-turbo-alpine-deps-worker,target=/app/.turbo/cache,sharing=locked \
    --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    turbo run build --filter=@repopulse/deps-worker --only \
 && pnpm --filter @repopulse/deps-worker deploy --prod --legacy --prefer-offline --trust-lockfile /prod/deps-worker \
 && rm -rf /prod/deps-worker/dist \
 && cp -r apps/deps-worker/dist /prod/deps-worker/dist \
 && rm -rf \
      /prod/deps-worker/src \
      /prod/deps-worker/tsconfig*.json \
      /prod/deps-worker/node_modules/@repopulse/*/src \
      /prod/deps-worker/node_modules/@repopulse/db/prisma \
      /prod/deps-worker/node_modules/.pnpm/@repopulse+*/node_modules/@repopulse/*/src \
      /prod/deps-worker/node_modules/.pnpm/@repopulse+db@*/node_modules/@repopulse/db/prisma \
 && for dir in /prod/deps-worker/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime; do \
      [ -d "$dir" ] && find "$dir" -maxdepth 1 -type f \
        ! -name 'client.js' \
        ! -name 'client.mjs' \
        ! -name 'query_compiler_fast_bg.postgresql.mjs' \
        ! -name 'query_compiler_fast_bg.postgresql.wasm-base64.mjs' \
        -delete; \
    done \
 && find /prod/deps-worker -type f \( \
      -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \
      -o -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.cts' \
      -o -name '*.tsbuildinfo' -o -name '*.md' -o -name 'README*' \
      -o -name 'LICENSE*' -o -name 'LICENCE*' -o -name 'CHANGELOG*' \
      -o -name 'tsconfig*.json' \
    \) -delete

# ---- Stage 3d: build web Next.js standalone bundle and prune non-runtime files
FROM build-packages AS build-web
ENV SKIP_TYPECHECK=1 \
    NODE_OPTIONS=--max-old-space-size=2048
COPY apps/web/ apps/web/
COPY VERSION ./
RUN --mount=type=cache,id=repopulse-turbo-alpine-web,target=/app/.turbo/cache,sharing=locked \
    --mount=type=cache,id=repopulse-nextjs,target=/app/apps/web/.next/cache \
    turbo run build --filter=@repopulse/web --only \
 && mkdir -p /prod \
 && cp -a apps/web/.next/standalone /prod/web \
 && mkdir -p /prod/web/apps/web/.next \
 && cp -a apps/web/.next/static /prod/web/apps/web/.next/static \
 && rm -rf /prod/web/node_modules/.pnpm/msgpackr-extract@* \
 && for dir in /prod/web/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime; do \
      [ -d "$dir" ] && find "$dir" -maxdepth 1 -type f \
        ! -name 'client.js' \
        ! -name 'client.mjs' \
        ! -name 'query_compiler_fast_bg.postgresql.mjs' \
        ! -name 'query_compiler_fast_bg.postgresql.wasm-base64.mjs' \
        -delete; \
    done \
 && find /prod/web -type d \( -name 'test' -o -name '__tests__' \) -prune -exec rm -rf {} + \
 && find /prod/web -type f \( \
      -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \
      -o -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.cts' \
      -o -name '*.tsbuildinfo' -o -name '*.md' -o -name 'README*' \
      -o -name 'LICENSE*' -o -name 'LICENCE*' -o -name 'CHANGELOG*' \
    \) -delete

# ---- Stage 4: strip Alpine runtime rootfs and flatten into a single layer
FROM node:26-alpine AS runtime-prep
RUN rm -rf \
      /usr/local/lib/node_modules \
      /usr/local/include \
      /usr/local/share/doc \
      /usr/local/share/man \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/corepack \
      /usr/local/bin/yarn \
      /usr/local/bin/yarnpkg \
      /usr/local/bin/docker-entrypoint.sh \
      /opt/yarn* \
      /root/.npm \
      /tmp/* \
      /var/cache/apk/* \
      /etc/apk \
      /var/lib/apk \
      /lib/apk \
      /sbin/apk \
      /usr/lib/libapk* \
 && addgroup --system --gid 1001 nodejs \
 && adduser --system --uid 1001 --ingroup nodejs nextjs \
 && mkdir -p /app \
 && chmod 1777 /tmp

FROM scratch AS runtime-base
COPY --from=runtime-prep / /
ENV PATH="/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    NODE_ENV=production
WORKDIR /app

# ---- Target: one-off database migrator (exits 0 once migrations are applied)
FROM runtime-base AS migrator
COPY --from=build-migrator /prod/migrator ./
USER node
CMD ["sh", "-c", "node node_modules/prisma/build/index.js migrate deploy --config prisma.config.js && node dist/bootstrap-app-role.js"]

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
COPY --from=build-web --chown=nextjs:nodejs /prod/web ./
USER nextjs
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:3000/api/health >/dev/null || exit 1
CMD ["node", "apps/web/server.js"]
