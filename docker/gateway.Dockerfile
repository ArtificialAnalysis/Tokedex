# syntax=docker/dockerfile:1.7

FROM node:22.23.4-bookworm-slim AS build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN corepack enable

WORKDIR /workspace/typescript

COPY typescript/package.json typescript/pnpm-lock.yaml typescript/pnpm-workspace.yaml ./
# Fetch before source files so code-only edits reuse the dependency layer.
RUN pnpm fetch --frozen-lockfile

COPY typescript/tsconfig.base.json typescript/tsconfig.json ./
COPY typescript/catalogue ./catalogue
COPY typescript/packages ./packages
# The dashboard's build scripts decide they are the main module with this helper.
COPY typescript/scripts/invoked-as-main.mjs ./scripts/invoked-as-main.mjs
COPY docs /workspace/docs
COPY docs-website/content /workspace/docs-website/content
COPY docs-website/src/lib/views.mjs docs-website/src/lib/example-models.mjs /workspace/docs-website/src/lib/
COPY docs-website/src/data/example-models.json /workspace/docs-website/src/data/
COPY docker/gateway-entrypoint.ts docker/gateway-container.tsup.config.ts \
     docker/gateway-entrypoint.tsconfig.json \
     docker/verify-gateway-image.mjs docker/stamp-release.mjs /workspace/docker/

RUN pnpm install --offline --frozen-lockfile
# The CLI's own build compiles the gateway, which needs the dashboard first;
# the gateway's build compiles the one CLI module it inlines.
RUN pnpm --filter @tokedex/gateway... --filter '!@tokedex/cli' build
RUN pnpm check:provider-runtime-config
RUN pnpm exec tsc --project /workspace/docker/gateway-entrypoint.tsconfig.json
RUN pnpm --filter @tokedex/gateway bundle
RUN pnpm --filter @tokedex/gateway exec tsup \
      --config /workspace/docker/gateway-container.tsup.config.ts
RUN node /workspace/docker/verify-gateway-image.mjs
# The release this image is: the publish workflow passes the tag without its v.
# Declared here, after the build, so it never invalidates the cached build layers.
ARG TOKEDEX_RELEASE=""
RUN node /workspace/docker/stamp-release.mjs "$TOKEDEX_RELEASE"
RUN --mount=type=cache,id=tokedex-gateway-pnpm-metadata,target=/root/.cache/pnpm,sharing=locked \
    pnpm --filter @tokedex/gateway deploy --prod --legacy --prefer-offline /opt/gateway

FROM node:22.23.4-bookworm-slim AS runtime

ENV HOME=/home/node
ENV NODE_ENV=production

WORKDIR /app

COPY --from=build --chown=node:node /opt/gateway/ ./

# The KEK, auth and unwritten-spend directories exist in the image, owned by
# node and 0700, because compose.self-host.yaml mounts a named volume over
# each: the KEK at TOKEDEX_KEK_DIR, the password pepper (User Management) in
# the auth directory, and spend the database would not take yet at the default
# TOKEDEX_SPEND_SPILL_DIR. Docker seeds an empty named volume with the image
# directory's owner and mode; without the directory the volume starts
# root:root 0755, and the gateway can neither tighten it to 0700 nor write its
# KEK, pepper or unwritten spend.
RUN mkdir -p /home/node/.tokedex \
    && install -d -m 0700 /home/node/.tokedex/auth \
    && install -d -m 0700 /home/node/.tokedex/state /home/node/.tokedex/state/spend-unwritten \
    && chown -R node:node /home/node \
    && install -d -o node -g node -m 0700 /var/lib/tokedex/kek

USER node

EXPOSE 4000

# A healthy start listens in about 2 s; a CPU-starved one took 22 s, so the
# start period leaves room before failures count. The check runs without the
# container's NODE_OPTIONS, so an operator's preloads do not run every 5 s.
HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=3 \
  CMD ["env", "-u", "NODE_OPTIONS", "node", "dist/healthcheck.js"]

ENTRYPOINT ["node", "dist/container-entrypoint.js"]
