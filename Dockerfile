# ---------- Base ----------
FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS base
WORKDIR /app

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Disable third-party install analytics (Scarf etc.) as defense-in-depth.
ENV DO_NOT_TRACK=1
ENV SCARF_ANALYTICS=false
# Pin pnpm via the package.json "packageManager" field. Its "+sha512." suffix
# is what lets corepack verify the download; without it corepack trusts TLS only.
# Node 25+ images no longer bundle corepack, so install it from npm.
RUN npm install -g corepack@0.36.0 && corepack enable

# Copy manifests early for caching. No glob on the lockfile: a missing lockfile
# must fail the build here, not degrade into a fresh resolution further down.
# pnpm-workspace.yaml carries the build-script approvals.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# ---------- Deps ----------
# Frozen, with no fallback. The image is what holds the provider secrets in
# production, so it must run exactly the dependency tree CI tested and Renovate's
# release-age cooldown vetted. A stale lockfile fails the build instead.
FROM base AS deps
RUN pnpm install --frozen-lockfile --ignore-scripts

# ---------- Build ----------
FROM deps AS builder
# Bring in build configs explicitly so Nest/tsc can find them
COPY tsconfig*.json nest-cli.json ./
# Copy the rest of the source
COPY . .
RUN ./node_modules/.bin/nest build
RUN pnpm prune --prod --ignore-scripts

# ---------- Runtime ----------
FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS runner
WORKDIR /app
ENV NODE_ENV=production

# Reported by GET /__version__. The release workflow passes the built commit;
# a local build without it reports "dev", as before.
ARG GIT_COMMIT=""
ENV GIT_COMMIT=$GIT_COMMIT

# Non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nestjs -u 1001 && \
    chown -R nestjs:nodejs /app
USER nestjs

# Only what we need
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

EXPOSE 3002

# `node -e` runs as CommonJS, which cannot `require` from this ESM package, so
# the probe uses the global fetch instead. It follows PORT and LISTEN_HOST, as
# the app does. The heartbeat answers 200 whatever its dependencies report, so
# this detects a dead process, not a degraded one.
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "const h = process.env.LISTEN_HOST || 'localhost'; fetch('http://' + (h.includes(':') ? '[' + h + ']' : h) + ':' + (process.env.PORT || 3002) + '/__heartbeat__').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" || exit 1

# Sentry's OpenTelemetry instrumentation must be preloaded before the app graph
# is linked; under ESM that means --import, not a top-level import in main.ts.
CMD ["node", "--import", "./dist/instrument.js", "dist/main.js"]
