# syntax=docker/dockerfile:1

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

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

RUN addgroup -S nextstian && adduser -S nextstian -G nextstian

COPY --from=builder --chown=nextstian:nextstian /app/package.json ./package.json
COPY --from=builder --chown=nextstian:nextstian /app/next.config.mjs ./next.config.mjs
COPY --from=builder --chown=nextstian:nextstian /app/node_modules ./node_modules
COPY --from=builder --chown=nextstian:nextstian /app/.next ./.next
COPY --from=builder --chown=nextstian:nextstian /app/content ./content

USER nextstian
EXPOSE 3000

CMD ["./node_modules/.bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
