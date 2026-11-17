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
| `LLM_MODEL`                                                                                         | `gemini-app-4-argon`                                                   |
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
another author fails with `wordpress-slug-conflict`. 401 fails the job as
`wordpress-auth-failed` and 403 as `wordpress-forbidden` (the account lacks a
permission, e.g. creating a category); both are permanent for that job key, so fix
WordPress and run again with a new operator key. 429/5xx/timeouts are retryable with the
same job key.

Each publication requests two editorial illustrations from `gpt-image-2.5` through
`LLM_BASE_URL`, using `LLM_API_KEY` and `LLM_TIMEOUT_MS`. No separate image credential
or environment variable is needed; both worker Jobs already receive these settings.
The image prompt lives in `prompts/article-image.md`: topics are untrusted data,
and only abstract objects and scenery are allowed, with no people, likenesses,
logos, trademarks or news photography. Bun converts generated PNGs to WebP at
most 1600 pixels wide before uploading to the media library with Korean alt text.
The cover is `featured_media`; a second image follows the first body section and
visibly says `AI로 생성한 이미지`.

Image failures do not block text publication. A sanitized JSON warning reports
`article-image-lookup-failed`, `article-image-generation-failed` or
`article-image-upload-failed`, with the article id and underlying failure code.
Stable per-article attachment slugs reuse media on refresh and recover a lost
upload response. A succeeded job replay performs no new image calls or uploads.
If one image fails, the post publishes without the new image pair; any successful
upload remains reusable on a later refresh.

Trend generation chooses exactly one topic category: `entertainment` (연예),
`sports` (스포츠), `economy` (경제), `society` (사회), `tech` (IT·과학),
or `life` (생활·문화). Zod rejects other categories for trend generation.
`wp-setup.sh` creates these terms idempotently. The legacy `trends` term stays
available for old category URLs; newly generated trend posts use the topic term.

To recategorize an existing published trend post, find its article id in the
worker data and run the existing refresh command with a unique operator key:

```sh
bun run worker refresh <article-id> recategorize-<article-id>-v1
```

Refresh regenerates the article from its remembered news sources, classifies the
new output, replaces its WordPress category and keeps the post id and slug.
It also updates the prose, so review the source availability and resulting copy.
Repeat for the desired legacy trend articles; do not use the same key for a
different article. This is an operator procedure, never an automatic migration.

Daily runs: the scheduled key `daily:<day>` allows one run a day and replays its result.
`bun run automation/cli.ts daily <ignored> <operator-key>` starts a deliberate run with
its own article (the public slug always comes from the model, never the date). If a post
was already published today (UTC) it stops with `daily-limit-reached`; add
`--force-new` to write a new post anyway. `--force-new` needs an operator key and does
not override `MAX_NEW_ARTICLES=0`.

`migrate-existing` publishes every approved article without a recorded post,
once. Pass `<article-id> <wp-slug>` to give an older article (whose stored
slug is `daily-YYYY-MM-DD`) a readable WordPress slug.
