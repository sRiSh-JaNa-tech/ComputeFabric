FROM node:22-alpine AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine

WORKDIR /app
RUN addgroup -g 10001 -S cfcomm && adduser -u 10001 -S -G cfcomm cfcomm

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
RUN mkdir -p /app/data && chown -R cfcomm:cfcomm /app

ENV PORT=5380 \
    CF_COMM_HOST=0.0.0.0 \
    CF_DISCOVERY_PORT=5381 \
    SQLITE_DB_PATH=/app/data/computefabric.db

EXPOSE 5380 8000

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:5380/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

USER cfcomm
CMD ["node", "dist/index.js"]
