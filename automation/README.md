# Automated writer

Collects configured official sources, generates one Korean post through the
CPA (OpenAI-compatible) endpoint, validates it and publishes it to WordPress
through the REST API. Run from the package root (`/app` in the container).

```sh
bun run job:daily                                      # at most one new post per UTC day
bun run worker refresh <article-id> <unique-job-key>   # regenerate, update the same post
bun run worker publish <article-id> [job-key]          # publish a persisted draft
bun run job:migrate-existing [<article-id> <wp-slug>]  # publish approved, never-posted articles
bun test --timeout 30000 ./tests/automation
```

## Configuration

| Variable                                                                                            | Default / use                                                          |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `BLOG_DATA_DIR`                                                                                     | `/data`; SQLite job state, sources, drafts, approved articles          |
| `SOURCE_CONFIG_PATH`                                                                                | `config/sources.json`                                                  |
| `LLM_BASE_URL`                                                                                      | `http://ytauto-cpa.youtube.svc.cluster.local:8317/v1`                  |
| `LLM_MODEL`                                                                                         | `gemini-4-argon-high`                                                  |
| `LLM_API_KEY`                                                                                       | required for generation (Secret `blog-llm`)                            |
| `WP_BASE_URL`                                                                                       | `http://blog.blog.svc.cluster.local:8080`                              |
| `WP_USER`                                                                                           | WordPress user that owns automated posts (Secret)                      |
| `WP_APP_PASSWORD`                                                                                   | that user's application password (Secret)                              |
| `HTTP_TIMEOUT_MS`, `SOURCE_MAX_BYTES`, `SOURCE_MAX_AGE_HOURS`, `LLM_TIMEOUT_MS`, `MAX_NEW_ARTICLES` | network/size/freshness bounds; `MAX_NEW_ARTICLES=0` disables new posts |

Every command fails (nonzero exit, `wordpress-not-configured`) before any
source or model call when the WordPress credentials are absent.

## Publication

Validation keeps the existing rules: exact allow-listed sources and verbatim
evidence quotes, a source link in every section, freshness, no HTML, images or
unsafe link schemes, no configured secrets. It also rejects reader-visible
internal details (article/source ids, hashes, model or prompt names). The
Markdown is rendered to HTML with raw HTML disabled, and a short `참고 자료`
list of the cited sources is appended.

The post is created with `status: publish`, the model's ASCII slug, the
description as excerpt, the category matched by slug or Korean name
(`개발 도구`, `서버 운영`, `자동화`; created when missing) and tags looked up or
created by name. The WordPress post id is recorded as the succeeded job
`wordpress-post:<article-id>`. Refresh updates that post (the slug never
changes). If a create succeeded but was not recorded, the next run finds the
post by slug and adopts it when the configured user wrote it; a slug owned by
another author fails with `wordpress-slug-conflict`. 401/403 fail the job as
`wordpress-auth-failed`; 429/5xx/timeouts are retryable with the same job key.

`migrate-existing` publishes every approved article without a recorded post,
once. Pass `<article-id> <wp-slug>` to give an older article (whose stored
slug is `daily-YYYY-MM-DD`) a readable WordPress slug.
