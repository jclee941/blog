# syntax=docker/dockerfile:1
# One image for the web server and every worker job (docs/architecture.md).
# Bun is pinned by tag AND digest; package.json "engines.bun" must name the same version
# (.cicd/build.sh refuses to tag an image whose bun --version differs).
ARG BUN_IMAGE=docker.io/oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock ./
# Runtime publication runs `astro build`, so astro stays; dev-only tools (checkers, linters) do not.
RUN CI=1 bun install --frozen-lockfile --production

FROM deps AS site
COPY astro.config.ts tsconfig.json ./
COPY src ./src
COPY public ./public
COPY db ./db
# Initial credential-free site: BLOG_ARTICLES_FILE is unset, so the catalog is empty (no fabricated posts).
RUN bun run build

FROM ${BUN_IMAGE} AS runtime
ARG BLOG_REVISION=unknown
ARG BLOG_IMAGE_ID=unknown
# Override the base image's descriptive labels so inspection names this application, not Bun.
LABEL org.opencontainers.image.title="jclee-blog" \
      org.opencontainers.image.description="blog.jclee.me web server and publication workers" \
      org.opencontainers.image.url="https://blog.jclee.me" \
      org.opencontainers.image.source="https://github.com/jclee941/blog" \
      org.opencontainers.image.revision="${BLOG_REVISION}" \
      org.opencontainers.image.version="${BLOG_IMAGE_ID}"
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    BLOG_DATA_DIR=/data \
    BLOG_INITIAL_SITE=/app/dist \
    SOURCE_CONFIG_PATH=/app/config/sources.json \
    HOME=/tmp \
    TMPDIR=/tmp
# Everything under /app is root-owned and read-only for the runtime user (UID/GID 1000).
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock astro.config.ts tsconfig.json ./
COPY src ./src
COPY public ./public
COPY db ./db
COPY config ./config
COPY prompts ./prompts
COPY automation ./automation
COPY --from=site /app/dist ./dist
USER 1000:1000
EXPOSE 8080
CMD ["bun", "run", "start"]
