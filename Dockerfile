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
    BUILD_SHA=$BUILD_SHA \
    APP_VERSION=$BUILD_REF

# Create explicit non-root UID/GID 10001 aligned with Kubernetes securityContext
RUN addgroup -g 10001 -S appgroup \
    && adduser -u 10001 -S appuser -G appgroup

# Install production-only dependencies
COPY --chown=appuser:appgroup package*.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && npm cache clean --force

# Copy complete dist artifact (dist/index.cjs, dist/public, dist/migrations/postgres,
# dist/migrations/pglite, and any dist/server/* modules) owned by appuser
COPY --from=builder --chown=appuser:appgroup /app/dist ./dist

# Ensure /app is owned by non-root user and remove write access to app code where unneeded
RUN chown -R appuser:appgroup /app

USER 10001:10001

EXPOSE 5000

# Probe the unauthenticated liveness endpoint on loopback
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:5000/live', (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

# Launch directly as PID 1 so SIGTERM/SIGINT reach Node for graceful shutdown
# Matches package.json "start" entrypoint (dist/index.cjs)
CMD ["node", "dist/index.cjs"]
