# Automated writer

Writes for "오늘의 온도". Picks a trending topic (Google Trends KR, then own feed clusters, then Google News),
collects the news pages behind it, generates one Korean post through the CPA
(OpenAI-compatible) endpoint, validates it and publishes it to WordPress through
the REST API. Production runs once a day (`10 7 * * *` KST) with hourly job keys
(`PUBLISH_PERIOD=hour`). Run from the package root (`/app` in the container).

```sh
bun run job:daily                                      # scheduled post for the configured UTC period
bun run job:digest [YYYY-MM-DD] [job-key]              # the Korean day's digest post (no model call)
bun run job:opendata                                   # public data blocks -> WordPress (no model call)
bun run worker refresh <article-id> <unique-job-key>   # regenerate, update the same post
bun run worker publish <article-id> [job-key]          # publish a persisted draft
bun run worker runs [YYYY-MM-DD]                       # that Korean day's run summary (runs.jsonl)
bun test --timeout 30000 ./tests/automation
```

## Configuration

| Variable                                                                                                               | Default / use                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `BLOG_DATA_DIR`                                                                                                        | `/data`; SQLite job state, sources, drafts, approved articles                                                                              |
| `SOURCE_CONFIG_PATH`                                                                                                   | `config/sources.json`                                                                                                                      |
| `LLM_BASE_URL`                                                                                                         | `http://192.168.50.220:8317/v1`                                                                                                            |
| `LLM_MODEL`                                                                                                            | `gemini-4-neon`                                                                                                                            |
| `LLM_FALLBACK_MODEL`                                                                                                   | comma-separated chain (unset by default); asked in order when `LLM_MODEL` fails at HTTP level                                              |
| `IMAGE_MODEL`                                                                                                          | `gemini-nano-banana-2.1`                                                                                                                   |
| `LLM_API_KEY`                                                                                                          | required for generation (Secret `blog-llm`)                                                                                                |
| `PUBLISH_PERIOD`                                                                                                       | `day` by default; `day` or `hour`; deployed workers use `hour`                                                                             |
| `WP_BASE_URL`                                                                                                          | `http://blog.blog.svc.cluster.local:8080`                                                                                                  |
| `WP_USER`                                                                                                              | WordPress user that owns automated posts (Secret)                                                                                          |
| `WP_APP_PASSWORD`                                                                                                      | that user's application password (Secret)                                                                                                  |
| `HTTP_TIMEOUT_MS`, `SOURCE_MAX_BYTES`, `SOURCE_MAX_AGE_HOURS`, `LLM_TIMEOUT_MS`, `LLM_STRICT_JSON`, `MAX_NEW_ARTICLES` | network/size/freshness bounds; `MAX_NEW_ARTICLES=0` disables new posts                                                                     |
| `TOPIC_MODE`                                                                                                           | `trends` (default) or `sources` (`config/sources.json`)                                                                                    |
| `TRENDS_RSS_URL`, `TRENDS_MAX_CANDIDATES`                                                                              | Trends feed (`https://trends.google.com/trending/rss?geo=KR`), candidates per run (8, max 20)                                              |
| `TOPIC_PRIORITY`                                                                                                       | `economy`; safe candidates in this category go first, `none` keeps feed order                                                              |
| `TOPIC_EXCLUDE`                                                                                                        | `entertainment,sports` (deployed: `entertainment,sports,tech,life`); safe candidates in these categories are never written, empty disables |
| `TOPIC_REQUIRE_LASTING`                                                                                                | `false` (deployed: `true`); when `true`, only candidates marked `lasting` by the classifier are eligible; quiet days skip cleanly          |
| `MIN_ARTICLE_CHARS`, `NEWS_MAX_BYTES`                                                                                  | minimum visible body length (1500); news page size bound (3000000)                                                                         |
| `NEWS_MAX_AGE_HOURS`                                                                                                   | `72`; maximum age of dated news pages during trend selection; undated pages remain eligible                                                |
| `SLACK_DIR`                                                                                                            | `/run/secrets/blog-slack`; Secret `blog-slack` files for daily, digest and public-data alerts                                              |
| `SLACK_API_URL`                                                                                                        | `https://slack.com/api`                                                                                                                    |
| `GOOGLE_NEWS_FALLBACK`                                                                                                 | `true` (deployed: `false`); use Google News clusters when Trends has no eligible topic; accepts `true` or `false`                          |
| `FEED_CONFIG_PATH`                                                                                                     | `config/feeds.json`; feed list (url, outlet, category, `official`) for the feed database                                                   |
| `FEED_RETENTION_HOURS`                                                                                                 | `168`; items older than this are deleted from `feeds.sqlite` (max 720)                                                                     |
| `FEED_WINDOW_HOURS`                                                                                                    | `12`; recent items clustered into stories (max 72)                                                                                         |
| `FEED_TOPICS`                                                                                                          | `true`; ask the feed database for stories after Trends; accepts `true` or `false`                                                          |
| `GOOGLE_NEWS_BASE_URL`                                                                                                 | `https://news.google.com`; Google News feed and publisher-decoding endpoint base                                                           |
| `DATA_GO_KR_SERVICE_KEY`                                                                                               | data.go.kr key (Secret `blog-opendata`): required by `opendata`, optional for `feeds` (policy-news feed)                                   |
| `DATA_GO_KR_BASE_URL`, `ODCLOUD_BASE_URL`                                                                              | data.go.kr gateways: `https://apis.data.go.kr` (key in the query), `https://api.odcloud.kr/api` (key in the Authorization header)          |

Every command fails (nonzero exit, `wordpress-not-configured`) before any
source or model call when the WordPress credentials are absent.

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

Each publication requests photo-style cover and body illustrations from Nano Banana 2.1
(`gemini-nano-banana-2.1`). Transient image failures are retried once with the same model.
The worker calls the shared gateway's Gemini `/v1beta/models/{model}:generateContent`
endpoint and reads the returned inline image. It uses `LLM_BASE_URL`, `LLM_API_KEY` and
`LLM_TIMEOUT_MS`. Explicit OpenAI-compatible image models use `/v1/images/generations`.
The image prompt lives in `prompts/article-image.md`: topics are untrusted data,
and only ordinary places and objects of the subject are shown as a real camera
would (no illustration or designed layout), with no people, likenesses, logos,
trademarks or recreation of the reported event. Articles may also supply `illustrations`
briefs (scene, alt text, caption); otherwise the request falls back to the title,
category, description, and each body figure's section heading and excerpt. Bun converts generated
images to WebP at most 1600 pixels wide before uploading to the media library with Korean alt text
and captions.
The cover is `featured_media`. The single-post view displays its saved attachment caption below the
photo. One to two body figures follow, spaced across sections from the
second on (at the end when the body has a single section), each carrying an AI image disclosure caption.

On first publication, an image failure still allows the text to be published. A sanitized JSON warning reports
`article-image-lookup-failed`, `article-image-generation-failed` or
`article-image-upload-failed`, with the article id, the image role and underlying failure code.
For successful daily publications, `runs` groups final image warnings by role, failed step and cause.
The 21:30 publication report includes those counts when at least one image was omitted.
A failed featured image leaves the post without images; a failed body figure keeps the featured
image and the figures before it.
Stable per-article attachment slugs reuse media on refresh and recover a lost
upload response. If a media lookup fails during an update, the published content stays intact.
After a transient failure the same job key can retry the update.
A succeeded job replay performs no new image calls or uploads.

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

Scheduled runs keep the `daily` command name. `PUBLISH_PERIOD=day` keeps the existing
UTC key `daily:YYYY-MM-DD` and article id `daily-YYYY-MM-DD` byte-for-byte.
`PUBLISH_PERIOD=hour` uses `daily:YYYY-MM-DDTHH` and article id
`daily-YYYY-MM-DD-HH`, also in UTC. The public slug still comes from the model.
A succeeded key replays its result without another post or image upload.
`MAX_NEW_ARTICLES=1` limits operator runs within the selected period; `0` disables
creation even with `--force-new`.

The deployed `daily` CronJob runs once a day at 07:10 (`10 7 * * *`,
`Asia/Seoul`). Its `Forbid` policy prevents overlap, and its 3000-second active
deadline stays below the 3600-second publishing period. The `digest` CronJob runs at
21:30 (`30 21 * * *`) and posts one summary of that Korean day's articles under key
`digest:YYYY-MM-DD`; with fewer than three articles it succeeds as `skipped` /
`too-few-articles`. The safety classifier also marks topics whose search demand lasts
(subscriptions, benefits, rules, prices, guides); those from Trends and the feed database are
tried before any news of the moment (or exclusively when `TOPIC_REQUIRE_LASTING=true`). `TOPIC_PRIORITY=economy` (default; `none` disables) then
tries safe candidates that the classifier placed in that category first. Candidates placed in a
`TOPIC_EXCLUDE` category (default `entertainment,sports`, deployed `entertainment,sports,tech,life`) are never written.

`bun run automation/cli.ts daily <ignored> <operator-key>` starts a deliberate run with
its own article (the public slug always comes from the model, never the date). If a post
was already published in the current UTC period it stops with `daily-limit-reached`; add
`--force-new` to write a new post anyway. `--force-new` needs an operator key and does
not override `MAX_NEW_ARTICLES=0`.

### Feed database

`bun run job:feeds` (the `feeds` CronJob, every 15 minutes) reads `FEED_CONFIG_PATH`,
stores new items in `feeds.sqlite` under `BLOG_DATA_DIR` and deletes items older than
`FEED_RETENTION_HOURS`. It needs no model key or WordPress credential and skips the writer
lease. Per-feed failures are reported in the result, not fatal, and `stale` lists outlets whose
feed answered without one item of the last 24 hours (feeds marked `official` are exempt: a
ministry publishes nothing over a weekend). When Trends has no
eligible topic and `FEED_TOPICS=true`, daily selection clusters the last `FEED_WINDOW_HOURS`
of items: headlines sharing two uncommon words form a story, and a story needs two distinct
outlets. At most six clusters are tried, with the same safety, coverage and rejection checks,
before Google News.

A feed entry with `"service": "policy-news"` is a data.go.kr service instead of a feed document:
정책브리핑 policy news is asked with `DATA_GO_KR_SERVICE_KEY` and the last two Korean days, and its
items are stored like any feed's. Without the key that feed alone is reported as failed
(`service-key-missing`).

When Trends and the feed database have no eligible topic, `GOOGLE_NEWS_FALLBACK=true` tries Google News
clusters from BUSINESS, SPORTS, ENTERTAINMENT, TECHNOLOGY, SCIENCE and HEALTH.
Section priority rotates randomly per run and their items are interleaved.
The same safety classifier, coverage and rejection checks run before
any publisher decoding. Each cluster needs two distinct outlets; at most six
eligible clusters are classified per run and at most five links per cluster
are decoded through Google's article-page and batchexecute handshake. A failed
decode drops that link. Publisher pages use the same article-text and
`NEWS_MAX_AGE_HOURS` checks as Trends, with two fresh-or-undated pages required.
Fallback articles use the same prompt, publication and remembered-source paths,
with the lead headline as their keyword and unknown (`null`) search traffic.

Discovery fetches Trends once, then at most six Google News section feeds.
At most six fallback clusters add 60 decoding requests, 30 publisher fetches,
one safety-model call and 24 article-model calls (including expansion, source broadening and repair).
Successful publication may also check five source links and request two images.
The daily trends run shares a 2700-second cancellation budget across discovery,
generation and publication, below the Job's 3000-second deadline.
Set `GOOGLE_NEWS_FALLBACK=false` to retain Trends-only selection.

The generate step also repairs gemini-app output quirks (bare URLs rewritten as
`[url](url)`, restyled or whole-article quotes): sources are restored from the
template and only verbatim quotes are kept. Bump `PROMPT_VERSIONS` in
`model.ts` after a prompt change.

Daily trends selection prepares, generates and validates each candidate inside
one failure boundary. A candidate-local `WorkerError` rejects that topic and
tries the next, including Google News clusters. Preparation errors are reported
when failed links leave too few usable pages; a cluster with enough usable
links can still proceed. Transient rejections are not remembered as permanent
exclusions, so the scheduled key can try them again.

If every rejected candidate failed transiently, the worker throws
`all-candidates-transient` and keeps the job retryable. That error carries its
`rejected` list. If at least one rejection was permanent, or no candidate failed,
exhaustion succeeds without a post.
Its recorded result includes `{"status":"skipped","code":"no-eligible-trend","rejected":[]}`; the CLI
exits zero and includes that result in its normal `status: succeeded` output.
The `rejected` list includes unusable articles from both Trends and Google News,
with each candidate's keyword and rejection code. Each rejection also prints a
`candidate-rejected` warning (keyword, cause), so it stays visible when a later candidate publishes.
The same period replays this no-op, and the next period checks the feed again.
An operator key can deliberately retry sooner. Shared feed/safety-classifier
failures still propagate. Cancellation, lease/storage errors, non-WorkerError
failures and shared configuration/credential errors also propagate; the exact
code lists and model-only HTTP distinctions are documented in `candidates.ts`.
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

`bun run job:opendata` (the `opendata` CronJob, 06:40 and 20:40 KST) reads 청약홈 (announcements,
plan prices, competition, winning scores, regional score statistics) and 한국주택금융공사 (디딤돌 and
jeonse loan rates) from data.go.kr and stores four HTML blocks in WordPress with
`POST /wp-json/blog/v1/data/<name>`: `housing-schedule`, `housing-scores`, `loan-didimdol` and
`loan-jeonse`. It needs `DATA_GO_KR_SERVICE_KEY` and the publisher credential; it uses no model, no
article store and no writer lease. Each block is built on its own: a failed one is listed in `failed` and
WordPress keeps its last version; when none is stored the run fails as `opendata-unavailable`
(retryable). A gateway refusal with reason 04 (the provider behind it did not answer) is asked
three times in all before the block counts as failed. Text from the API is escaped, and WordPress keeps only the markup a post may hold.

The worker records the latest successful publication and outstanding notifications for each
block in `BLOG_DATA_DIR/opendata-alerts.sqlite`. The first failure alerts the operator with the
block name and last known success. Further failures in that outage stay quiet. A successful
publication closes that block's outage and queues a recovery. Undelivered notifications are
retried on later runs in order. If Slack accepts a message but its acknowledgement is lost,
a retry can deliver a duplicate.
