# syntax=docker/dockerfile:1
# Worker image for the scheduled publication jobs (docs/architecture.md). The public site is
# WordPress (deploy/k3s/wordpress.yaml); this image only writes to it through the REST API.
# Bun is pinned by tag AND digest; package.json "engines.bun" must name the same version
# (.cicd/build.sh refuses to tag an image whose bun --version differs).
ARG BUN_IMAGE=docker.io/oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock ./
# Runtime dependencies only; dev-only tools (checkers, linters) stay out of the image.
RUN CI=1 bun install --frozen-lockfile --production

FROM ${BUN_IMAGE} AS runtime
ARG BLOG_REVISION=unknown
ARG BLOG_IMAGE_ID=unknown
# Override the base image's descriptive labels so inspection names this application, not Bun.
LABEL org.opencontainers.image.title="jclee-blog" \
      org.opencontainers.image.description="blog.jclee.me publication worker (WordPress REST API)" \
      org.opencontainers.image.url="https://blog.jclee.me" \
      org.opencontainers.image.source="https://github.com/jclee941/blog" \
      org.opencontainers.image.revision="${BLOG_REVISION}" \
      org.opencontainers.image.version="${BLOG_IMAGE_ID}"
WORKDIR /app
# Process settings only: the root filesystem is read-only and /tmp is the writable mount. Worker
# settings come from the deployment (deploy/k3s/worker.env), never from the image.
ENV NODE_ENV=production \
    HOME=/tmp \
    TMPDIR=/tmp
# Everything under /app is root-owned and read-only for the runtime user (UID/GID 1000).
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock ./
COPY src ./src
COPY db ./db
COPY config ./config
COPY prompts ./prompts
COPY automation ./automation
USER 1000:1000
CMD ["bun", "run", "job:daily"]
