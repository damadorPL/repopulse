# syntax=docker/dockerfile:1
# Build from the monorepo root:
#   docker build -f apps/deps-sandbox/Dockerfile -t repopulse-deps-sandbox .
#
# deps-sandbox runs package managers (npm, pnpm, Bun, uv, Poetry) on untrusted manifests to regenerate lockfiles.
# It holds no secrets except its own bearer token. Compose runs it with a read-only rootfs, a
# tmpfs on /tmp (job dirs, caches), cap_drop ALL, no-new-privileges, pids / memory / CPU limits, on the internal
# `deps_sandbox` network whose only way out is the `deps-egress` allowlist proxy.
#
# Debian slim (glibc) rather than Alpine: the Bun and uv release binaries are glibc builds.

# Global ARG so the official uv image stage can be referenced via `COPY --from=uv-bin`.
ARG UV_VERSION=0.13.13

FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv-bin

# ---- Build stages: same pattern as deploy/alpine/Dockerfile -----------------------------------------------------
FROM node:26-trixie-slim AS base
RUN npm install -g --no-audit --no-fund pnpm@12.26.0 turbo@2.11.13
ENV PNPM_CONFIG_TRUST_LOCKFILE=true \
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false \
    TURBO_TELEMETRY_DISABLED=1
WORKDIR /app

# Stage 1: prune the monorepo down to @repopulse/deps-sandbox and its workspace deps
FROM base AS pruner
COPY . .
RUN turbo prune @repopulse/deps-sandbox --docker

# Stage 2: install deps (cached on lockfile/package.json), build, and prune non-runtime files
FROM base AS installer
COPY --from=pruner /app/out/json/ .
COPY --from=pruner /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
# `--filter @repopulse/deps-sandbox...` skips root devDependencies (oxlint, vitest, etc.).
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    pnpm install --frozen-lockfile --trust-lockfile --filter @repopulse/deps-sandbox...
COPY --from=pruner /app/out/full/ .
RUN --mount=type=cache,id=repopulse-turbo-debian,target=/app/.turbo/cache,sharing=locked \
    --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=pnpm-cache,target=/root/.cache/pnpm \
    turbo run build --filter=@repopulse/deps-sandbox \
 && pnpm --filter @repopulse/deps-sandbox deploy --prod --legacy --prefer-offline --trust-lockfile /prod/deps-sandbox \
 && rm -rf /prod/deps-sandbox/dist \
 && cp -r apps/deps-sandbox/dist /prod/deps-sandbox/dist \
 && rm -rf \
      /prod/deps-sandbox/src \
      /prod/deps-sandbox/tsconfig*.json \
      /prod/deps-sandbox/Dockerfile* \
      /prod/deps-sandbox/docker-entrypoint.sh \
      /prod/deps-sandbox/node_modules/@repopulse/*/src \
      /prod/deps-sandbox/node_modules/.pnpm/@repopulse+*/node_modules/@repopulse/*/src \
 && find /prod/deps-sandbox -type f \( \
      -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \
      -o -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.cts' \
      -o -name '*.tsbuildinfo' -o -name '*.md' -o -name 'README*' \
      -o -name 'LICENSE*' -o -name 'LICENCE*' -o -name 'CHANGELOG*' \
    \) -delete

# ---- Runtime preparation (separate cached tool layers, then flattened into `FROM scratch`) -------------------------
FROM node:26-trixie-slim AS runner-prep

# Pinned tool versions (each released at least two weeks before it was pinned). The tool-version checks in
# src/commands.ts (lockfile formats, packageManager majors) assume these majors: re-check them on every bump.
# UV_VERSION is declared at global scope above for the `uv-bin` stage.
ARG NPM_VERSION=12.2.3
ARG PNPM_VERSION=12.26.0
ARG BUN_VERSION=1.4.5
ARG POETRY_VERSION=2.5.2
ARG TARGETARCH

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# python3 for uv / Poetry, tini as PID 1 (reaps orphaned grandchildren of killed jobs), CA certificates for TLS
# through the CONNECT proxy. No curl, no compilers.
RUN DEBIAN_FRONTEND=noninteractive apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates python3 tini \
 && rm -rf /var/lib/apt/lists/*

# Pinned npm (skip self-upgrade if base image already ships it) + strip Corepack and bundled Yarn.
# Corepack would download arbitrary package-manager versions (and widen the egress allowlist).
RUN if [ "$(npm --version)" != "${NPM_VERSION}" ]; then \
      npm install -g --ignore-scripts --no-audit --no-fund "npm@${NPM_VERSION}"; \
    fi \
 && (corepack disable >/dev/null 2>&1 || true) \
 && rm -rf /usr/local/bin/corepack /usr/local/lib/node_modules/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
 && rm -rf /root/.npm /tmp/*

# Native pnpm and Bun builds straight from their per-platform npm packages (integrity-checked by npm, no install
# scripts). Bun's x64 "baseline" build runs on CPUs without AVX2.
RUN case "${TARGETARCH:-amd64}" in \
      amd64) PNPM_PKG=exe.linux-x64;   BUN_PKG=bun-linux-x64-baseline ;; \
      arm64) PNPM_PKG=exe.linux-arm64; BUN_PKG=bun-linux-aarch64 ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && npm install -g --ignore-scripts --no-audit --no-fund \
      "@pnpm/${PNPM_PKG}@${PNPM_VERSION}" "@oven/${BUN_PKG}@${BUN_VERSION}" \
 && GLOBAL_MODULES="$(npm root -g)" \
 && install -m 0755 "${GLOBAL_MODULES}/@pnpm/${PNPM_PKG}/pnpm" /usr/local/bin/pnpm \
 && install -m 0755 "${GLOBAL_MODULES}/@oven/${BUN_PKG}/bin/bun" /usr/local/bin/bun \
 && npm uninstall -g "@pnpm/${PNPM_PKG}" "@oven/${BUN_PKG}" \
 && rm -rf /root/.npm /tmp/*

# Official uv static binary (kept below apt/npm/pnpm/bun so uv bumps reuse all earlier layers).
COPY --from=uv-bin /uv /usr/local/bin/uv

# Poetry in its own virtualenv (created by uv with the system Python; never downloads a Python).
RUN UV_PYTHON_DOWNLOADS=never uv venv --no-cache --python /usr/bin/python3 /opt/poetry \
 && UV_PYTHON_DOWNLOADS=never uv pip install --no-cache --compile-bytecode --python /opt/poetry/bin/python \
      "poetry==${POETRY_VERSION}" \
 && ln -s /opt/poetry/bin/poetry /usr/local/bin/poetry \
 && npm --version && pnpm --version && bun --version && uv --version && poetry --version

# Unprivileged user for the server and every package manager it starts.
RUN groupadd --gid 10001 sandbox \
 && useradd --uid 10001 --gid sandbox --home-dir /tmp --no-create-home --shell /usr/sbin/nologin sandbox

# Allowlisted environment for every process (Coolify injects the app's whole .env into each service).
# `sed` strips CR in case the script was checked out with CRLF line endings.
COPY --chown=root:root apps/deps-sandbox/docker-entrypoint.sh /usr/local/bin/deps-sandbox-entrypoint
RUN sed -i 's/\r$//' /usr/local/bin/deps-sandbox-entrypoint \
 && chmod 0555 /usr/local/bin/deps-sandbox-entrypoint \
 && rm -rf \
      /usr/local/include \
      /usr/share/doc \
      /usr/share/man \
      /usr/share/info \
      /usr/local/bin/docker-entrypoint.sh \
      /var/cache/apt \
      /var/lib/apt/lists/* \
      /tmp/* \
 && mkdir -p /app \
 && chmod 1777 /tmp

# ---- Flattened final runtime image (single OS layer + single app layer) ---------------------------------------------
FROM scratch AS runner
COPY --from=runner-prep / /
ENV PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    NODE_ENV=production \
    PORT=3003 \
    HOME=/tmp \
    DEPS_SANDBOX_TMP_DIR=/tmp \
    COREPACK_ENABLE_STRICT=0 \
    PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
# Root-owned and read-only for the sandbox user.
COPY --from=installer --chown=root:root /prod/deps-sandbox /app
USER sandbox
EXPOSE 3003
# `docker exec` (healthchecks) gets the container's full environment: drop it with `env -i` before probing.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["/usr/bin/env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "/bin/bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/3003 && printf 'GET /health HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n' >&3 && IFS= read -r status <&3 && case \"$status\" in *' 200 '*) exit 0;; *) exit 1;; esac"]
ENTRYPOINT ["/usr/local/bin/deps-sandbox-entrypoint", "/usr/bin/tini", "--"]
CMD ["node", "dist/server.js"]
