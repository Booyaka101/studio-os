# Studio OS - single-container deployment.
# Multi-stage build so better-sqlite3 compiles cleanly if a prebuilt binary
# is unavailable for the container's Node ABI, while keeping runtime slim.
FROM node:22 AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY src ./src
COPY views ./views
COPY public ./public
COPY scripts ./scripts

# SQLite database + email outbox live here - mount a volume to persist.
ENV DB_PATH=/app/data/studio.db
VOLUME /app/data

ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "src/server.js"]
