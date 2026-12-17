# syntax=docker/dockerfile:1.7

#
# Unified image build for the deployable services. The build context is the repo
# root; pick a service with --target:
#
#   docker build -f docker/Dockerfile --target control-plane -t control-plane .
#   docker build -f docker/Dockerfile --target relay         -t relay .
#   docker build -f docker/Dockerfile --target meeting-service -t meeting-service .
#   docker build -f docker/Dockerfile --target mem0          -t mem0 .
#   docker build -f docker/Dockerfile --target web           -t web .
#   docker build -f docker/Dockerfile --target meeting       -t meeting .
#
# The plain Node services share one pipeline (base tools → workspace manifests →
# per-service install + build → portable production deploy). Web uses Next's
# standalone output; all targets still share the base and manifest layers.
#
# Control Plane — Fastify BFF + daemon WS gateway (packages/control-plane). The
#   runtime also carries schema/migration files for the external migration
#   runner and the self-contained Setup Server;
#   it deliberately contains no Prisma CLI.
# Relay — shared integration ingress (packages/relay).
# Meeting service — api, scheduler and IdP of the Google Meeting service (packages/meeting-service), with its migrations.
# Memory plugin — centralized Mem0 MCP wrapper (packages/memory-plugin-mem0).
# Web console — Next.js (packages/web).
# Meeting runner — one browser slot of a meeting pod (packages/meeting).

# ───────────────────────────────── base ─────────────────────────────────────
# Slim is enough for the builder: the only source-compiled native dep
# (better-sqlite3, a transitive dep of prisma we never use at runtime) has its
# build disabled in pnpm-workspace.yaml (allowBuilds), and every other approved
# build (prisma engines, sharp, esbuild, unrs-resolver) ships a prebuilt binary —
# so no node-gyp toolchain is needed.
# Exact patch + digest on every FROM (Dependabot can't see an ARG) so a release never ships whichever Node a floating tag resolved to.
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS base
WORKDIR /app
ENV PNPM_HOME=/pnpm \
  PATH=/pnpm:$PATH \
  NEXT_TELEMETRY_DISABLED=1
RUN npm install --global corepack@0.36.0 && corepack enable

# Resilient registry fetches — slow/flaky npmjs responses otherwise abort install.
RUN printf 'fetch-retries=5\nfetch-retry-maxtimeout=600000\nfetch-retry-mintimeout=20000\nfetch-timeout=600000\nnetwork-concurrency=8\n' >> /root/.npmrc

# ─────────────────────────────── manifests ──────────────────────────────────
# Copy install inputs before source so code-only changes reuse the dependency layer.
FROM base AS manifests
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .pnpmfile.mjs ./
COPY patches/ patches/
COPY scripts/ scripts/
COPY packages/activation-policy/package.json packages/activation-policy/
COPY packages/message/package.json packages/message/
COPY packages/protocol/package.json packages/protocol/
COPY packages/connection/package.json packages/connection/
COPY packages/observability/package.json packages/observability/
COPY packages/control-plane/package.json packages/control-plane/
COPY packages/setup/package.json packages/setup/
COPY packages/daemon/package.json packages/daemon/
COPY packages/relay/package.json packages/relay/
COPY packages/memory-plugin-mem0/package.json packages/memory-plugin-mem0/
COPY packages/web/package.json packages/web/
COPY packages/k8s-client/package.json packages/k8s-client/
COPY packages/object-store/package.json packages/object-store/
COPY packages/meeting/package.json packages/meeting/
COPY packages/meeting-service/package.json packages/meeting-service/

# ───────────────────────── control-plane: prisma ────────────────────────────
# Generate on the runner's own platform: Prisma's wasm schema parser misreads valid schemas under QEMU arm64.
FROM --platform=$BUILDPLATFORM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS cp-prisma
WORKDIR /app
ENV PNPM_HOME=/pnpm \
  PATH=/pnpm:$PATH
RUN npm install --global corepack@0.36.0 && corepack enable
COPY --from=manifests /root/.npmrc /root/.npmrc
COPY --from=manifests /app ./
RUN --mount=type=cache,id=pnpm-build,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@agentconnect.md/control-plane"
COPY tsconfig.base.json ./
COPY packages/control-plane/prisma.config.ts packages/control-plane/tsconfig.json packages/control-plane/
COPY packages/control-plane/prisma packages/control-plane/prisma
RUN pnpm --filter "@agentconnect.md/control-plane" prisma:generate

# ───────────────────────── control-plane: build ─────────────────────────────
# Install the control-plane, the self-contained Setup Server package, and
# their workspace deps (skips the daemon and its native better-sqlite3 build).
FROM manifests AS cp-builder
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm install --frozen-lockfile \
  --filter "@agentconnect.md/control-plane..." \
  --filter "@agentconnect.md/setup..."

# Source last — editing app code no longer busts the install layer above.
COPY . .

COPY --from=cp-prisma /app/packages/control-plane/src/generated/prisma packages/control-plane/src/generated/prisma

# Build the dependency closure once; Prisma was generated in cp-prisma.
RUN pnpm --config.enable-pre-post-scripts=false \
  --filter "@agentconnect.md/control-plane..." build:package

# Bundle the Setup Server and its runtime dependencies.
RUN pnpm --filter "@agentconnect.md/setup" build:package

# Materialize the same portable production bundle used by the other plain Node
# services. The pnpm hook removes Prisma's build-only optional peers while
# preserving real runtime packages (notably Resvg's native binding).
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm --config.inject-workspace-packages=true \
  --filter "@agentconnect.md/control-plane" \
  deploy --prod /control-plane

# ──────────────────────── control-plane: runtime ────────────────────────────
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS control-plane
WORKDIR /app/packages/control-plane
ENV NODE_ENV=production \
  PORT=8080 \
  HOST=0.0.0.0

# ca-certificates: outbound TLS to Postgres/OIDC.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Production dependencies, built workspace packages, and the version-matched
# Prisma schema/migrations used by the schema-export init container.
COPY --from=cp-builder /control-plane ./
COPY --from=cp-builder /app/packages/setup/dist /app/packages/setup/dist
COPY --from=cp-builder /app/packages/setup/package.json /app/packages/setup/package.json

# CI replaces the dev manifest version with the effective image tag for OpenAPI and telemetry.
ARG CONTROL_PLANE_VERSION=""
RUN if echo "$CONTROL_PLANE_VERSION" | grep -qE '^v?[0-9]+\.[0-9]+\.[0-9]+'; then \
  CONTROL_PLANE_VERSION="$CONTROL_PLANE_VERSION" node -e "const fs=require('node:fs');const p='package.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.version=process.env.CONTROL_PLANE_VERSION.replace(/^v/,'');fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n')"; \
  fi

EXPOSE 8080
CMD ["node", "dist/index.js"]

# ───────────────────────────── relay: build ─────────────────────────────────
# The unified ingress plane (packages/relay). No Prisma — the relay holds no
# database. Pulls only activation-policy + message + protocol + connection +
# observability + relay (skips CP/daemon/web).
FROM manifests AS relay-builder
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@agentconnect.md/relay..."

COPY . .

# Build the relay and its dependency closure once.
RUN pnpm --filter "@agentconnect.md/relay..." build:package

# Materialize a portable production-only package. Per-command workspace
# injection includes the built protocol/connection packages without changing
# install semantics for the rest of the monorepo.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm --config.inject-workspace-packages=true \
  --filter "@agentconnect.md/relay" \
  deploy --prod /relay

# ───────────────────────────── relay: runtime ───────────────────────────────
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS relay
WORKDIR /app/packages/relay
ENV NODE_ENV=production \
  PORT=8080 \
  HOST=0.0.0.0

# ca-certificates: outbound TLS to the control-plane (rc/* control wire).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Production dependencies and built relay/workspace packages only.
COPY --from=relay-builder /relay ./

EXPOSE 8080
CMD ["node", "dist/index.js"]

# ──────────────────────── meeting-service: prisma ───────────────────────────
# Generated on the runner's own platform, as the Control Plane's client is.
FROM --platform=$BUILDPLATFORM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS meeting-service-prisma
WORKDIR /app
ENV PNPM_HOME=/pnpm \
  PATH=/pnpm:$PATH
RUN npm install --global corepack@0.36.0 && corepack enable
COPY --from=manifests /root/.npmrc /root/.npmrc
COPY --from=manifests /app ./
RUN --mount=type=cache,id=pnpm-build,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@agentconnect.md/meeting-service"
COPY tsconfig.base.json ./
COPY packages/meeting-service/prisma.config.ts packages/meeting-service/tsconfig.json packages/meeting-service/
COPY packages/meeting-service/prisma packages/meeting-service/prisma
RUN pnpm --filter "@agentconnect.md/meeting-service" prisma:generate

# ──────────────────────── meeting-service: build ────────────────────────────
FROM manifests AS meeting-service-builder
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@agentconnect.md/meeting-service..."

COPY . .

COPY --from=meeting-service-prisma /app/packages/meeting-service/src/generated/prisma packages/meeting-service/src/generated/prisma

# Prisma was generated above, so the pre-build generate step is skipped.
RUN pnpm --config.enable-pre-post-scripts=false \
  --filter "@agentconnect.md/meeting-service..." build:package

# The deployed package keeps prisma/ (its `files`), which the chart's migrate Job exports.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm --config.inject-workspace-packages=true \
  --filter "@agentconnect.md/meeting-service" \
  deploy --prod /meeting-service

# ─────────────────────── meeting-service: runtime ───────────────────────────
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS meeting-service
WORKDIR /app/packages/meeting-service
ENV NODE_ENV=production \
  PORT=8080 \
  HOST=0.0.0.0

# ca-certificates: outbound TLS to Postgres, the object store and the transcription API.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --from=meeting-service-builder /meeting-service ./

# The operator's command line is the same binary: `agentconnect-meeting-service accounts list` in any of its pods.
RUN chmod 0755 dist/index.js \
  && ln -s /app/packages/meeting-service/dist/index.js /usr/local/bin/agentconnect-meeting-service

# The base image's unprivileged `node` user; the chart runs it read-only.
USER 1000:1000

EXPOSE 8080
ENTRYPOINT ["agentconnect-meeting-service"]
CMD ["api"]

# ──────────────────────────── daemon: build ─────────────────────────────────
# The edge unit (packages/daemon). Distinct from the RUNTIME SANDBOX image
# (docker/runtime-sandbox.Dockerfile): this runs the daemon, that one is what an
# agent's ACP runtime executes inside. Under --k8s the daemon starts no runtime
# locally, so this image carries no ACP runtimes at all.
FROM manifests AS daemon-builder
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@agentconnect.md/daemon..."

COPY . .

# Build the daemon and its dependency closure once.
RUN pnpm --filter "@agentconnect.md/daemon..." build:package

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm --config.inject-workspace-packages=true \
  --filter "@agentconnect.md/daemon" \
  deploy --prod /daemon

# ─────────────────────────── daemon: runtime ────────────────────────────────
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS daemon
WORKDIR /app/packages/daemon
ENV NODE_ENV=production \
  # The port the daemon DIALS on a ready sandbox pod's IP — the shim listens there, not here.
  AC_K8S_SHIM_PORT=8085 \
  # The kubelet is the supervisor: it restarts the container, so an in-pod self-upgrade would exit for a version the cluster never asked for.
  AGENTCONNECT_SUPERVISOR=k8s

# git is load-bearing even here: a self-hosted agent on this daemon still clones
# locally, and the workspace seam only moves git into a sandbox for agents that
# have one. ca-certificates covers outbound TLS to the control plane and to
# providers (direct-connect, for now).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git tini \
  && rm -rf /var/lib/apt/lists/*

COPY --from=daemon-builder /daemon ./

# CI replaces the dev manifest version with the effective image tag for fleet and upgrade state.
ARG DAEMON_VERSION=""
# Only a semver-shaped value is written: a local `bake` passes VERSION=local, and a package
# version of "local" would be a nonsense answer rather than an obviously absent one.
RUN if echo "$DAEMON_VERSION" | grep -qE '^v?[0-9]+\.[0-9]+\.[0-9]+'; then \
  DAEMON_VERSION="$DAEMON_VERSION" node -e "const fs=require('node:fs');const p='package.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.version=process.env.DAEMON_VERSION.replace(/^v/,'');fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n')"; \
  fi

# Non-root, and a fixed uid so a daemon state volume survives a rollout.
RUN groupadd --gid 10002 daemon-user \
  && useradd --uid 10002 --gid 10002 --home-dir /var/lib/agentconnect --create-home daemon-user \
  && chown -R 10002:10002 /var/lib/agentconnect
ENV HOME=/var/lib/agentconnect
USER 10002:10002

# tini so a SIGTERM reaches the daemon and its drain actually runs — without it
# PID 1 ignores the signal and every rollout ends in SIGKILL mid-drain.
# The interpreter is the entrypoint and the subcommand is the CMD, so a deployment that needs a
# flag states `args` as the daemon's own argv instead of restating how the image is launched.
ENTRYPOINT ["/usr/bin/tini", "--", "node", "dist/index.js"]
CMD ["run", "--k8s"]

# ────────────────────────────── web: build ──────────────────────────────────
FROM manifests AS web-builder
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@agentconnect.md/web..."

COPY . .

# NEXT_PUBLIC_CP_URL is baked to the same-origin "/cp/api/v1" base so the browser
# calls the versioned Control Plane API through the shared ingress host (path
# /cp/* → CP, which serves its routes under /api/v1). This is a build-time
# FALLBACK only: the deploy injects CP_URL at runtime (window.__AC_ENV), so one
# image serves test and prod. Social login (Logto) config is NOT baked either —
# it's injected at runtime from container env via src/lib/public-env.tsx.
# Build fingerprint baked into the bundle (see packages/web/next.config.mjs). .git
# is dropped from the context, so the release version and git sha are passed as
# build args; CI sets them to the effective image tag and its source commit.
ARG APP_VERSION=""
ARG GIT_SHA=""
ARG BUILD_TIME=""
ENV NEXT_PUBLIC_CP_URL=/cp/api/v1 \
  APP_VERSION=$APP_VERSION \
  GIT_SHA=$GIT_SHA \
  BUILD_TIME=$BUILD_TIME
# Keep the runtime copy stable when an application has no public assets yet.
RUN mkdir -p packages/web/public \
  && pnpm --filter "@agentconnect.md/web..." build:package

# ───────────────────────────── web: runtime ─────────────────────────────────
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS web
WORKDIR /app/packages/web
ENV NODE_ENV=production \
  NEXT_TELEMETRY_DISABLED=1 \
  PORT=8080 \
  HOSTNAME=0.0.0.0

# Next's standalone output contains only traced production dependencies. Static
# and public assets are intentionally separate, so copy them beside server.js.
COPY --from=web-builder /app/packages/web/.next/standalone /app
COPY --from=web-builder /app/packages/web/.next/static /app/packages/web/.next/static
COPY --from=web-builder /app/packages/web/public /app/packages/web/public

EXPOSE 8080
CMD ["node", "server.js"]

# ───────────────── memory-plugin-mem0 (wrapper): build ───────────────────────
# The centralized external-memory wrapper (packages/memory-plugin-mem0) served in
# HTTP mode — an MCP server that forwards to a Mem0 backend. Depends only on
# protocol + external libs (no Prisma, no daemon/connection/message).
FROM manifests AS mem0-builder
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@agentconnect.md/memory-plugin-mem0..."

COPY . .

# protocol → memory-plugin-mem0 (topological).
RUN pnpm --filter "@agentconnect.md/memory-plugin-mem0..." build:package

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm --config.inject-workspace-packages=true \
  --filter "@agentconnect.md/memory-plugin-mem0" \
  deploy --prod /memory-plugin-mem0

# ───────────────── memory-plugin-mem0 (wrapper): runtime ─────────────────────
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS mem0
WORKDIR /app/packages/memory-plugin-mem0
# HTTP (remote) mode is the deployable shape; each request carries its own
# X-Mem0-Api-Key, so no credential is baked in. PORT matches the chart's mem0.port.
ENV NODE_ENV=production \
  PORT=8788 \
  HOST=0.0.0.0 \
  MCP_TRANSPORT=http \
  MEM0_DIALECT=oss

# ca-certificates: outbound TLS to the Mem0 backend when it is served over https.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Production dependencies and built workspace packages only.
COPY --from=mem0-builder /memory-plugin-mem0 ./

EXPOSE 8788
CMD ["node", "dist/cli.js"]

# ─────────────────────────── meeting runner: build ──────────────────────────
# The meeting runner (packages/meeting): one per browser container of a meeting pod (google-meeting-service.md §5.1).
FROM manifests AS meeting-builder
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@agentconnect.md/meeting..."

COPY . .

RUN pnpm --filter "@agentconnect.md/meeting..." build:package

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm --config.inject-workspace-packages=true \
  --filter "@agentconnect.md/meeting" \
  deploy --prod /meeting

# ────────────────────────── meeting runner: runtime ─────────────────────────
# Chrome, Xvfb, PulseAudio and opusenc for one browser slot; the chart runs one container per slot, each as its own uid.
FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS meeting
ENV NODE_ENV=production \
  LANG=C.UTF-8 \
  DEBIAN_FRONTEND=noninteractive

# The runner starts its own PulseAudio server per attempt on a private socket, so no client may spawn one (meeting-notetaker.md §4.3).
# Google Chrome stable for amd64 and arm64 from Google's repository; its package takes the repository over with its own keyring.
RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates wget tini xvfb \
  pulseaudio pulseaudio-utils opus-tools \
  fonts-noto-cjk fonts-dejavu-core fonts-liberation \
  && mkdir -p /etc/pulse/client.conf.d && printf 'autospawn = no\n' > /etc/pulse/client.conf.d/00-agentconnect.conf \
  && wget -q -O /usr/share/keyrings/google-chrome.asc https://dl.google.com/linux/linux_signing_key.pub \
  && printf 'Types: deb\nURIs: https://dl.google.com/linux/chrome-stable/deb/\nSuites: stable\nComponents: main\nArchitectures: %s\nSigned-By: /usr/share/keyrings/google-chrome.asc\n' \
    "$(dpkg --print-architecture)" > /etc/apt/sources.list.d/google-chrome.sources \
  && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
  && rm -f /usr/share/keyrings/google-chrome.asc && grep -q '^Signed-By: /usr/share/keyrings/google-chrome.gpg' /etc/apt/sources.list.d/google-chrome.sources \
  && rm -rf /var/lib/apt/lists/* /var/cache/debconf/*-old /var/log/apt /var/log/dpkg.log

WORKDIR /app/packages/meeting
COPY --from=meeting-builder /meeting ./

# CI sets the release version, which the runner reports in its hello; only a semver-shaped value is written.
ARG MEETING_VERSION=""
RUN if echo "$MEETING_VERSION" | grep -qE '^v?[0-9]+\.[0-9]+\.[0-9]+'; then \
  MEETING_VERSION="$MEETING_VERSION" node -e "const fs=require('node:fs');const p='package.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.version=process.env.MEETING_VERSION.replace(/^v/,'');fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n')"; \
  fi \
  && chmod 0755 dist/runner/main.js \
  && ln -s /app/packages/meeting/dist/runner/main.js /usr/local/bin/agentconnect-meeting-runner

# Every tool a slot runs must be here on every platform the image is built for.
RUN google-chrome-stable --version && command -v Xvfb && pulseaudio --version && command -v parec && command -v pactl \
  && opusenc --version && agentconnect-meeting-runner --version

# The base image's unprivileged user; the chart runs each container as its own uid with HOME on its own /tmp.
USER 1000:1000
ENV HOME=/tmp

# tini reaps the browser's orphaned helpers and passes SIGTERM to the runner, which leaves its call before the pod goes.
ENTRYPOINT ["/usr/bin/tini", "--", "agentconnect-meeting-runner"]
