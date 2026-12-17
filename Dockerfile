# syntax=docker/dockerfile:1
# Persistent Node.js backend container for WallDrop4K (server.js)
# Includes Express API, Sharp image processing, Eleventy rebuilds, and ONNX Runtime Web assets.

FROM node:22-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

# Install production runtime dependencies first for clean Docker layer caching.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Copy application source (node_modules, _site, .cache, .env excluded via .dockerignore).
COPY . .

# Prepare persistent cache directory mount point and pre-build static _site output.
RUN mkdir -p /app/.cache/pinterest /app/.cache/models /app/.cache/downloads \
  && chmod 700 /app/.cache \
  && npm run build

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
