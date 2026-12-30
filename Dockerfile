# Meridian: one container that serves the API, the web app, the MCP endpoint and the agent harness.
# Data (SQLite database and the secrets key) lives on a mounted volume at /data.
FROM node:22-bookworm-slim

# CA certificates for outbound HTTPS from the Claude harness and the warehouse connectors
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/engine/package.json packages/engine/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund

COPY packages packages
COPY apps apps
RUN npm run build -w @meridian/web && rm -rf apps/server/data

ENV NODE_ENV=production \
    MERIDIAN_DB=/data/meridian.db \
    MERIDIAN_DATA_DIR=/data \
    MERIDIAN_SECURE_COOKIES=true \
    HOME=/home/node

# run as the unprivileged node user; /data is prepared at start-up because volumes mount as root
RUN mkdir -p /data && chown -R node:node /data /app
COPY --chmod=755 docker-start.sh /usr/local/bin/docker-start.sh
EXPOSE 8787
CMD ["/usr/local/bin/docker-start.sh"]
