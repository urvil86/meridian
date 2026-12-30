#!/bin/sh
# Railway mounts the volume owned by root; hand it to the node user, then start Meridian as that user.
set -e
mkdir -p /data
if [ "$(id -u)" = "0" ]; then
  chown -R node:node /data
  exec su node -s /bin/sh -c 'cd /app && exec node --import tsx apps/server/src/main.ts'
fi
cd /app && exec node --import tsx apps/server/src/main.ts
