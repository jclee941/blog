# Automated writer

Writes for "오늘의 온도". Picks a trending topic (Google Trends KR, own feed clusters, and
optionally Google News), collects the news pages behind it, generates one Korean post through an
OpenAI-compatible gateway, validates it and publishes it to WordPress through the REST API.
Schedule and deadline live in `deploy/k3s/jobs.yaml` (`AGENTS.md` `## SCHEDULED JOBS`), and
deployed settings live in `deploy/k3s/worker.env`. Run from the package root (`/app` in the
container).

```sh
bun run job:daily                                      # scheduled post for the configured period
bun run job:digest [YYYY-MM-DD] [job-key]              # the Korean day's digest post (no model call)
bun run job:opendata                                   # public data blocks -> WordPress (no model call)
bun run worker refresh <article-id> <unique-job-key>   # regenerate, update the same post
bun run worker publish <article-id> [job-key]          # publish a persisted draft
bun run worker runs [YYYY-MM-DD]                       # that Korean day's run summary (runs.jsonl)
bun test ./tests/automation
```

## Configuration

Authoritative schema and code defaults live in `automation/config.ts` (`ENV_KEYS`); deployment
overrides live in `deploy/k3s/worker.env` (`blog-env` ConfigMap) and per-Job env in
`deploy/k3s/jobs.yaml` (enforced by `tests/infra/config-contract.test.ts`).

| Variable                   | Role and owning source                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `BLOG_DATA_DIR`            | Persistent storage root for SQLite state, sources, drafts and approved articles (`worker.env`)                |
| `SOURCE_CONFIG_PATH`       | Technical-source allow-list JSON path (`automation/config.ts` default)                                        |
| `HTTP_TIMEOUT_MS`          | Request timeout in ms for source fetches and WordPress REST (`automation/config.ts` default)                  |
| `SOURCE_MAX_BYTES`         | Byte cap per fetched technical source page (`automation/config.ts` default)                                   |
| `SOURCE_MAX_AGE_HOURS`     | Maximum technical-source age enforced before approval (`automation/config.ts` default)                        |
| `MAX_NEW_ARTICLES`         | Period creation cap; setting `0` blocks new posts even with `--force-new` (`worker.env`)                      |
| `PUBLISH_PERIOD`           | Publishing window key unit: `day` (KST calendar day) or `hour` (UTC hour) (`worker.env`)                      |
| `LEASE_WAIT_MS`            | Writer lease wait budget in ms before failing as `storage-busy` (`jobs.yaml` per Job; default in `config.ts`) |
| `MIN_ARTICLE_CHARS`        | Minimum visible body character count (`automation/length.ts`, `worker.env`)                                   |
| `LLM_BASE_URL`             | OpenAI-compatible LLM/image gateway base URL (`worker.env`)                                                   |
| `LLM_MODEL`                | Primary text generation model ID (`worker.env`)                                                               |
| `LLM_FALLBACK_MODEL`       | Comma-separated fallback model IDs tried on HTTP errors (`worker.env`)                                        |
| `DEEP_RESEARCH_MODELS`     | Comma-separated Deep Research agent IDs tried via native Gemini SSE; empty disables (`worker.env`)            |
| `DEEP_RESEARCH_TIMEOUT_MS` | Per-request timeout in ms for Deep Research SSE calls (`automation/config.ts` default)                        |
| `IMAGE_MODEL`              | Primary image generation model ID (`worker.env`)                                                              |
| `LLM_API_KEY`              | Bearer credential for gateway calls (Secret `blog-llm`)                                                       |
| `LLM_TIMEOUT_MS`           | Per-request timeout in ms for model calls (`worker.env`)                                                      |
| `LLM_NETWORK_RETRY_MS`     | Wait in ms before retrying a dropped model connection (`automation/config.ts` default)                        |
| `LLM_STRICT_JSON`          | `true` uses strict `json_schema`; `false` uses plain JSON object mode (`worker.env`)                          |
| `WP_BASE_URL`              | In-cluster WordPress base URL answering without redirect (`worker.env`)                                       |
| `WP_USER`                  | WordPress publisher username (`wp-setup.sh`, Secret `blog-wp-publisher`)                                      |
| `WP_APP_PASSWORD`          | WordPress application password (`wp-setup.sh`, Secret `blog-wp-publisher`)                                    |
| `TOPIC_MODE`               | Candidate source selector: `trends` or `sources` (`automation/config.ts` default)                             |
| `TRENDS_RSS_URL`           | Google Trends RSS endpoint (`automation/config.ts` default)                                                   |
| `TRENDS_MAX_CANDIDATES`    | Maximum Trends items screened per run (`automation/config.ts` default)                                        |
| `TOPIC_PRIORITY`           | Category ranked first within each topic provider, or `none` (`worker.env`)                                    |
| `TOPIC_EXCLUDE`            | Comma-separated categories excluded from publication (`worker.env`)                                           |
| `TOPIC_REQUIRE_LASTING`    | When `true`, skips transient news unless classifier sets `lasting` (`worker.env`)                             |
| `GOOGLE_NEWS_FALLBACK`     | When `true`, tries Google News clusters when Trends/feeds yield no article (`worker.env`)                     |
| `GOOGLE_NEWS_BASE_URL`     | Google News RSS and batchexecute decode gateway URL (`automation/config.ts` default)                          |
| `NEWS_MAX_BYTES`           | Byte cap per downloaded news page (`automation/config.ts` default)                                            |
| `NEWS_MAX_AGE_HOURS`       | Maximum dated news age considered during topic selection (`automation/config.ts` default)                     |
| `FEED_CONFIG_PATH`         | Feed registry JSON path (`config/feeds.json`, `automation/config.ts` default)                                 |
| `FEED_RETENTION_HOURS`     | History retention window in `feeds.sqlite` (`automation/config.ts` default)                                   |
| `FEED_WINDOW_HOURS`        | Recent item window grouped into feed stories (`automation/config.ts` default)                                 |
| `FEED_TOPICS`              | When `true`, topic selection screens self-hosted feed clusters alongside Trends (`worker.env`)                |
| `DATA_GO_KR_SERVICE_KEY`   | data.go.kr key (Secret `blog-opendata`): required by `opendata`, optional for `policy-news` feed              |
| `DATA_GO_KR_BASE_URL`      | data.go.kr gateway taking the key in query parameters (`automation/config.ts` default)                        |
| `ODCLOUD_BASE_URL`         | data.go.kr odcloud gateway taking `Authorization` header (`automation/config.ts` default)                     |
| `SLACK_DIR`                | Directory holding `blog-slack` Secret files (`automation/config.ts` default, mounted in `jobs.yaml`)          |
| `SLACK_API_URL`            | Slack Web API base URL (`automation/config.ts` default)                                                       |

Every command fails (`wordpress-not-configured`) before any source or model call when WordPress
credentials are absent.

## Publication

Validation keeps the existing rules: exact allow-listed sources and verbatim
evidence quotes, a source link in every section, freshness, no HTML, images or
unsafe link schemes, no configured secrets. It also rejects reader-visible
internal details (article/source ids, hashes, model or prompt names). The
Markdown is rendered to HTML with raw HTML disabled, and a short `참고 자료`
list of the cited sources is appended.

News publication dates are read from `article:published_time`, `pubdate`,
`datePublished` meta tags or JSON-LD and stored as UTC timestamps. Missing or
unparsable dates stay `null`. Dates without a UTC offset are read as KST. A trend needs at least two fetchable pages that
are no older than `NEWS_MAX_AGE_HOURS` or have no known publication date.
Generation receives the current Asia/Seoul date and time and each source's
publication date so past events are described in the appropriate tense.

The post is created with `status: publish`, the model's ASCII slug, the
description as excerpt, the category resolved strictly by slug against
WordPress terms managed by `wp-setup.sh` (`BLOG_CATEGORIES`; a missing slug fails
permanently with `wordpress-category-missing`), and tags looked up or created by
name. The WordPress post id is recorded as the succeeded job
`wordpress-post:<article-id>`. Refresh updates that post (the slug never
changes). If a create succeeded but was not recorded, the next run finds the
post by slug and adopts it when the configured user wrote it; a slug owned by
another author fails with `wordpress-slug-conflict`. 401 fails the job as
`wordpress-auth-failed` and 403 as `wordpress-forbidden` (insufficient account
permissions); both are permanent for that job key, so fix WordPress and run again
with a new operator key. 429/5xx/timeouts are retryable with the same job key.

Each publication requests photo-style cover and body illustrations from `IMAGE_MODEL`
(`deploy/k3s/worker.env`). Transient image failures are retried once with the same model.
The worker calls the gateway's Gemini `/v1beta/models/{model}:generateContent`
endpoint and reads the returned inline image using `LLM_BASE_URL`, `LLM_API_KEY` and
`LLM_TIMEOUT_MS`. Explicit OpenAI-compatible image models use `/v1/images/generations`.
The image prompt lives in `prompts/article-image.md`: topics are untrusted data,
and only ordinary places and objects of the subject are shown as a real camera
would (no illustration or designed layout), with no people, likenesses, logos,
trademarks or recreation of the reported event. Articles may also supply `illustrations`
briefs (scene, alt text, caption); otherwise the request falls back to the title,
category, description, and each body figure's section heading and excerpt. Bun converts generated
images to WebP before uploading to the media library with Korean alt text and captions.
The cover is `featured_media`. The single-post view displays its saved attachment caption below the
photo. One to two body figures follow, spaced across sections from the
second on (at the end when the body has a single section), each carrying an AI image disclosure caption.

On first publication, an image failure still allows the text to be published. A sanitized JSON warning reports
`article-image-lookup-failed`, `article-image-generation-failed` or
`article-image-upload-failed`, with the article id, the image role and underlying failure code.
For successful daily publications, `runs` groups final image warnings by role, failed step and cause.
The evening publication report (`digest`) includes those counts when at least one image was omitted.
A failed featured image leaves the post without images; a failed body figure keeps the featured
image and the figures before it.
Stable per-article attachment slugs reuse media on refresh and recover a lost
upload response. If a media lookup fails during an update, the published content stays intact.
After a transient failure the same job key can retry the update.
A succeeded job replay performs no new image calls or uploads.

Trend generation chooses one category from `TopicCategorySchema` (`src/core/schema.ts`);
`BLOG_CATEGORIES` in `deploy/k3s/wordpress/blog-hardening.php` owns all WordPress slugs,
Korean names, descriptions, search indexing and navigation visibility, and `wp-setup.sh`
creates/syncs them. The legacy `trends` term remains unindexed for old category URLs.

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

Scheduled runs keep the `daily` command name. `PUBLISH_PERIOD=day` keys by the
Korean calendar date (`kstDay`, `daily:YYYY-MM-DD` and article id `daily-YYYY-MM-DD`);
`PUBLISH_PERIOD=hour` uses UTC `daily:YYYY-MM-DDTHH` and `daily-YYYY-MM-DD-HH`.
The public slug still comes from the model. A succeeded key replays its result without
another post or image upload. `MAX_NEW_ARTICLES` limits operator runs within the
selected period; `0` disables creation even with `--force-new`.

The `blog-daily` and `blog-digest` CronJobs (`deploy/k3s/jobs.yaml`, `AGENTS.md`
`## SCHEDULED JOBS`) use `concurrencyPolicy: Forbid`, exit-`42` pod failure policy
and their configured `activeDeadlineSeconds`. `digest` builds one summary of the Korean
day's articles under key `digest:YYYY-MM-DD`; with fewer than `MIN_DIGEST_ARTICLES`
it succeeds as `skipped` / `too-few-articles`. The safety classifier also marks topics
whose search demand lasts (`lasting`); `TOPIC_REQUIRE_LASTING`, `TOPIC_PRIORITY`, and
`TOPIC_EXCLUDE` in `deploy/k3s/worker.env` filter and prioritize candidates across Trends
and feed clusters.

`bun run automation/cli.ts daily <ignored> <operator-key>` starts a deliberate run with
its own article (the public slug always comes from the model, never the date). If a post
was already published in the current period it stops with `daily-limit-reached`; add
`--force-new` to write a new post anyway. `--force-new` needs an operator key and does
not override `MAX_NEW_ARTICLES=0`.

### Feed database

`bun run job:feeds` (`blog-feeds` CronJob in `deploy/k3s/jobs.yaml`) reads `FEED_CONFIG_PATH`,
stores new items in `feeds.sqlite` under `BLOG_DATA_DIR` and deletes items older than
`FEED_RETENTION_HOURS`. It needs no model key or WordPress credential and skips the writer
lease. Per-feed failures are reported in the result, not fatal, and `stale` lists outlets whose
feed answered without a recent item (`official` feeds are exempt over weekends). When
`FEED_TOPICS=true`, daily selection clusters items within `FEED_WINDOW_HOURS`: headlines
sharing two uncommon words form a story, requiring two distinct outlets. Clusters are tried
with the same safety, coverage and rejection checks alongside Trends.

A feed entry with `"service": "policy-news"` is a data.go.kr service instead of a feed document:
정책브리핑 policy news is asked with `DATA_GO_KR_SERVICE_KEY` and the last two Korean days, and its
items are stored like any feed's. Without the key that feed alone is reported as failed
(`service-key-missing`).

When Trends and the feed database yield no article and `GOOGLE_NEWS_FALLBACK=true`, selection
tries Google News clusters from BUSINESS, SPORTS, ENTERTAINMENT, TECHNOLOGY, SCIENCE and HEALTH.
Section priority rotates randomly per run and their items are interleaved.
The same safety classifier, coverage and rejection checks run before
any publisher decoding. Each cluster needs two distinct outlets; eligible clusters are classified
and links are decoded through Google's article-page and batchexecute handshake. A failed
decode drops that link. Publisher pages use the same article-text and
`NEWS_MAX_AGE_HOURS` checks as Trends, with two fresh-or-undated pages required.
Fallback articles use the same prompt, publication and remembered-source paths,
with the lead headline as their keyword and unknown (`null`) search traffic.

The daily trends run enforces `RUN_BUDGET_MS.daily` (`automation/worker.ts`) below the
`blog-daily` Job `activeDeadlineSeconds` (`deploy/k3s/jobs.yaml`) so cleanup and alerts
finish within `SHUTDOWN_MS`. Set `GOOGLE_NEWS_FALLBACK=false` to disable Google News fallback.

The `generate` step also receives an optional sanitized `researchBrief` and extra
`reference` source snapshots collected by `automation/deep-research.ts` (if enabled
via `DEEP_RESEARCH_MODELS`; transport or model failures warn as
`deep-research-skipped` and proceed with the fetched news sources). It also repairs
Gemini web output quirks (bare URLs rewritten as
`[url](url)`, restyled or whole-article quotes): sources are restored from the
template and only verbatim quotes are kept. `promptVersion` is derived automatically from
the SHA-256 hash of `prompts/*.md` (`promptsHash` in `automation/model.ts`).

Daily trends selection prepares, generates and validates each candidate inside
one failure boundary (`automation/boundary.ts`). A candidate-local `WorkerError` rejects
that topic and tries the next, including Google News clusters. Preparation errors are
reported when failed links leave too few usable pages; a cluster with enough usable links
can still proceed. Transient rejections are not remembered as permanent exclusions, so the
scheduled key can try them again.

If every rejected candidate failed transiently, the worker throws
`all-candidates-transient` and keeps the job retryable. That error carries its
`rejected` list. If at least one rejection was permanent, or no candidate failed,
exhaustion succeeds without a post.
Its recorded result includes `{"status":"skipped","code":"no-eligible-trend","rejected":[]}`; the CLI
exits zero and includes that result in its normal `status: succeeded` output.
The `rejected` list includes unusable articles from all providers,
with each candidate's keyword and rejection code. Each rejection also prints a
`candidate-rejected` warning (keyword, cause), so it stays visible when a later candidate publishes.
The same period replays this no-op, and the next period checks again.
An operator key can deliberately retry sooner. Shared feed/safety-classifier
failures still propagate. Cancellation, lease/storage errors, non-WorkerError
failures and shared configuration/credential errors also propagate; `automation/boundary.ts`
and `automation/candidates.ts` hold the exact failure classification rules.
The source-list, refresh and publish paths retain their existing retry behavior.

News-page requests and citation link checks follow at most three HTTP redirects,
using the final response body. Every hop must use HTTP(S), omit URL credentials
and remain on the original registrable domain; an IP-literal destination is
always refused. Domain comparison approximates the public suffix list with the
last two labels, or three for common category/country suffixes such as `.co.kr`,
`.or.kr`, `.go.kr`, `.co.uk` and `.com.au`. This is not full public-suffix or DNS
private-address filtering; the existing HTTP(S)/credential checks remain intact.
Other request paths, including the model and WordPress, keep manual redirects.

## Public data blocks

`bun run job:opendata` (`blog-opendata` CronJob in `deploy/k3s/jobs.yaml`) reads 청약홈
(announcements, plan prices, competition, winning scores, regional score statistics) and
한국주택금융공사 (디딤돌 and jeonse loan rates) from data.go.kr and stores the HTML blocks
listed in `BLOG_DATA_BLOCKS` (`blog-opendata.php`) via `POST /wp-json/blog/v1/data/<name>`:
`housing-schedule`, `housing-scores`, `loan-didimdol` and `loan-jeonse`. It needs
`DATA_GO_KR_SERVICE_KEY` and the publisher credential; it uses no model, no article store and no
writer lease. Each block is built on its own: a failed one is listed in `failed` and WordPress keeps
its last version; when none is stored the run fails as `opendata-unavailable` (retryable). A
gateway refusal with reason 04 (the provider behind it did not answer) is retried up to the bounded
attempt limit before the block counts as failed. Text from the API is escaped, and WordPress keeps
only the markup a post may hold.

The worker records the latest successful publication and outstanding notifications for each
block in `BLOG_DATA_DIR/opendata-alerts.sqlite` (`automation/opendata-alerts.ts`). The first
failure alerts the operator with the block name and last known success. Further failures in that
outage stay quiet. A successful publication closes that block's outage and queues a recovery.
Undelivered notifications are retried on later runs in order. If Slack accepts a message but its
acknowledgement is lost, a retry can deliver a duplicate.
