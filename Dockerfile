# syntax=docker/dockerfile:1.7
# Production multi-stage Dockerfile for CyberDocGen
# Pin image digest for air-gapped / immutable enterprise releases:
#   node:22.14.0-alpine@sha256:<verified-digest>

# -----------------------------------------------------------------------------
# Stage 1: Builder
# -----------------------------------------------------------------------------
FROM node:22.14.0-alpine AS builder

WORKDIR /app

ARG BUILD_SHA=unknown
ARG BUILD_REF=unknown

# Install full dependencies (including devDependencies for Vite + esbuild)
COPY package*.json ./
RUN npm ci --ignore-scripts

# Copy application source (filtered by .dockerignore)
COPY . .

# Build Vite frontend (dist/public) and Express CJS server bundle (dist/index.cjs)
# plus SQL migrations (dist/migrations/postgres & dist/migrations/pglite)
ENV NODE_ENV=production \
    VITE_BUILD_SHA=$BUILD_SHA \
    VITE_APP_VERSION=$BUILD_REF

RUN npm run build

# -----------------------------------------------------------------------------
# Stage 2: Hardened Production Runtime
# -----------------------------------------------------------------------------
FROM node:22.14.0-alpine AS production

WORKDIR /app

ARG BUILD_SHA=unknown
ARG BUILD_REF=unknown

# Runtime & release metadata environment variables
ENV NODE_ENV=production \
    DEPLOYMENT_MODE=cloud \
    LOCAL_SERVER=true \
    HOST=0.0.0.0 \
    PORT=5000 \
    NPM_CONFIG_CACHE=/tmp/.npm \
    BUILD_SHA=$BUILD_SHA \
    APP_VERSION=$BUILD_REF

# Create explicit non-root UID/GID 10001 aligned with Kubernetes securityContext
# and prepare /app and writable npm cache directory before switching to non-root
RUN addgroup -g 10001 -S appgroup \
    && adduser -u 10001 -S appuser -G appgroup \
    && chown 10001:10001 /app \
    && mkdir -p /tmp/.npm \
    && chown 10001:10001 /tmp/.npm \
    && chmod 1777 /tmp

# Switch to non-root before installing dependencies to avoid a 100+ MB duplicate
# layer from a post-install recursive chown -R
USER 10001:10001

# Install production-only dependencies as non-root UID/GID 10001
COPY --chown=10001:10001 package*.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && npm cache clean --force \
    && rm -rf /tmp/.npm

# Copy complete dist artifact (dist/index.cjs, dist/public, dist/migrations/postgres,
# dist/migrations/pglite, and any dist/server/* modules) owned by UID/GID 10001
COPY --from=builder --chown=10001:10001 /app/dist ./dist

EXPOSE 5000

# Probe the unauthenticated liveness endpoint on loopback
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:5000/live', (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

# Launch directly as PID 1 so SIGTERM/SIGINT reach Node for graceful shutdown
# Matches package.json "start" entrypoint (dist/index.cjs)
CMD ["node", "dist/index.cjs"]
