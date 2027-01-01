# syntax=docker/dockerfile:1

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV NEXTSTIAN_MIGRATIONS_DIR=/app/drizzle

RUN addgroup -S nextstian && adduser -S nextstian -G nextstian \
  && mkdir -p /app/.nextstian && chown -R nextstian:nextstian /app/.nextstian

# Runtime dependencies (includes next, pg, drizzle-orm, better-auth, fflate, tsx,
# and @electric-sql/pglite with its .wasm/.data assets for PGlite fallback).
COPY --from=prod-deps --chown=nextstian:nextstian /app/node_modules ./node_modules
COPY --from=builder --chown=nextstian:nextstian /app/package.json ./package.json
COPY --from=builder --chown=nextstian:nextstian /app/next.config.mjs ./next.config.mjs
# Start entry used instead of `next start` only when NEXTSTIAN_REALTIME=1.
COPY --from=builder --chown=nextstian:nextstian /app/server.mjs ./server.mjs
COPY --from=builder --chown=nextstian:nextstian /app/tsconfig.json ./tsconfig.json
COPY --from=builder --chown=nextstian:nextstian /app/.next ./.next
# Drizzle SQL migrations and meta/_journal.json are required at runtime by ensureDbReady() and db:migrate.
COPY --from=builder --chown=nextstian:nextstian /app/drizzle ./drizzle
# Starter documentation corpus imported on first boot when the database has no documents.
COPY --from=builder --chown=nextstian:nextstian /app/content ./content
# CLI scripts (db:migrate, setup, docs:import, docs:export) and their shared library modules.
COPY --from=builder --chown=nextstian:nextstian /app/scripts ./scripts
COPY --from=builder --chown=nextstian:nextstian /app/lib ./lib

USER nextstian
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Run idempotent Drizzle SQL migrations before starting Next.js (exec preserves PID 1 signal handling).
# With NEXTSTIAN_REALTIME=1 the realtime start entry serves the same app; otherwise `next start` as before.
CMD ["sh", "-c", "./node_modules/.bin/tsx scripts/db-migrate.ts && if [ \"${NEXTSTIAN_REALTIME:-}\" = 1 ]; then exec node server.mjs -H 0.0.0.0 -p \"${PORT:-3000}\"; else exec ./node_modules/.bin/next start -H 0.0.0.0 -p \"${PORT:-3000}\"; fi"]
