# ---------- Base ----------
FROM node:24-alpine@sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81 AS base
WORKDIR /app

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Disable third-party install analytics (Scarf etc.) as defense-in-depth.
ENV DO_NOT_TRACK=1
ENV SCARF_ANALYTICS=false
# Pin pnpm via the package.json "packageManager" field (corepack verifies its integrity)
# instead of pulling pnpm@latest at build time.
RUN corepack enable

# Copy manifests early for caching
COPY package.json pnpm-lock.yaml* ./

# ---------- Deps ----------
FROM base AS deps
RUN if [ -f pnpm-lock.yaml ]; then \
      pnpm install --frozen-lockfile --ignore-scripts; \
    else \
      echo "⚠️  pnpm-lock.yaml not found; doing non-frozen install"; \
      pnpm install --ignore-scripts; \
    fi

# ---------- Build ----------
FROM deps AS builder
# Bring in build configs explicitly so Nest/tsc can find them
COPY tsconfig*.json nest-cli.json ./
# Copy the rest of the source
COPY . .
RUN ./node_modules/.bin/nest build
RUN pnpm prune --prod --ignore-scripts

# ---------- Runtime ----------
FROM node:24-alpine@sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81 AS runner
WORKDIR /app
ENV NODE_ENV=production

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
# the probe uses the global fetch instead.
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://localhost:3002/__heartbeat__').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" || exit 1

# Sentry's OpenTelemetry instrumentation must be preloaded before the app graph
# is linked; under ESM that means --import, not a top-level import in main.ts.
CMD ["node", "--import", "./dist/instrument.js", "dist/main.js"]
