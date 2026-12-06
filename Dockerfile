# Node 22 (not Bun): HAP-NodeJS, ciao and unifi-protect all target Node (B1). Node >= 22.18 strips TypeScript types
# natively, so there is no build step. Build context is this package directory (see docker-compose.yml).
FROM node:22-bookworm-slim

WORKDIR /app

# Exact pins in package.json keep this reproducible without a lockfile. ffmpeg-for-homebridge's postinstall downloads
# its static ffmpeg build (libfdk_aac, needed for AAC-ELD).
COPY package.json ./
RUN npm install --omit=dev --no-package-lock && npm cache clean --force

COPY src/ src/

ENV NODE_ENV=production \
    DATA_DIR=/data \
    HEALTH_PORT=5057

# The health endpoint answers 200 even while UniFi Protect is down; only a dead process fails this check.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.HEALTH_PORT || 5057) + '/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "src/index.ts"]
