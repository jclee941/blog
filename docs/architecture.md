# Automated blog architecture

blog.jclee.me ("오늘의 온도", a Korean news explainer blog with a warm serif theme) is a WordPress
site (theme GeneratePress, plugin Site Kit by Google) running in the k3s namespace `blog`
(`deploy/k3s`, see `ops/README.md`). This repository additionally ships the automated writer: a
Bun 1.4.4 worker that picks a trending Korean topic (Google Trends KR, then own feed clusters, then Google News), collects
the news pages behind it, asks the model for one grounded Korean article per configured UTC period
(one per hour in production), validates it, generates a featured image and in-body illustrations
and publishes it through the WordPress REST API. Content
state is runtime data on the `blog-data` volume, never a Git checkout. No production articles or
synthetic source snapshots ship in the repository.

Search Console, Analytics and AdSense are connected in wp-admin through Site Kit; the worker has no
Google settings or credentials.

## Runtime and dependency pins

| Dependency                      | Exact version |
| ------------------------------- | ------------- |
| Bun runtime and package manager | 1.4.4         |
| Zod                             | 4.6.7         |
| ky                              | 2.2.0         |
| @types/bun                      | 1.4.4         |
| oxlint                          | 1.89.0        |
| oxlint-tsgolint                 | 7.0.2005      |

The Bun resolver generated `bun.lock`. Bun supplies SQLite, the test runner, TypeScript checking,
formatting and Markdown rendering; do not install parallel packages for them.

Worker base image:
`docker.io/oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d`.
WordPress, WP-CLI and MariaDB images are pinned by digest in `deploy/k3s`.

## Commands

Run from the repository root or `/app` in the image:

| Command                                     | Behavior                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| `bun install --frozen-lockfile`             | Reproducible dependency installation                                     |
| `bun run check`                             | Strict types of core + core tests, then automation + its tests           |
| `bun run check:core`                        | Core and core-test strict type checking                                  |
| `bun run check:types`                       | All TypeScript in the repository                                         |
| `bun run lint`                              | Type-aware oxlint, warnings treated as failures                          |
| `bun run format:check`                      | Bun formatter, using `.oxfmtrc.json`                                     |
| `bun run test`                              | Every test suite (core, automation, CI, infra, domain)                   |
| `bun run job:daily`                         | Collect, generate, validate, approve and publish at most one article     |
| `bun run job:digest [YYYY-MM-DD]`           | Publish the Korean day's digest post (today when omitted)                |
| `bun run job:opendata`                      | Build the public data blocks from data.go.kr and store them in WordPress |
| `bun run worker publish <article-id> [key]` | Validate and publish a stored draft                                      |
| `bun run worker refresh <article-id> <key>` | Regenerate an existing article from current sources, same post           |

`.cicd/check.sh` runs check, check:types, lint, format:check and test; `.cicd/build.sh` builds and
smoke-tests the worker image (`automation/README.md` documents worker configuration and failures).

CLI work exits nonzero on missing model or WordPress configuration, validation failure, corrupt
storage or a failed REST call, ending with a sanitized `{"status":"failed","code":...}` line.
Unknown errors also print a bounded, redacted error name and message before that line.
Transient failures persist as `retryable` and exit `1`. A failure recorded as `failed` exits `42`;
so does a replay of that key, which reports `job-already-failed`.
A successful idempotent replay returns the original job result without creating another post.

## Environment contract (worker)

| Variable                 | Default / meaning                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `BLOG_DATA_DIR`          | `/data`; local persistent storage root                                                                                          |
| `SOURCE_CONFIG_PATH`     | `/app/config/sources.json`; source allow-list                                                                                   |
| `HTTP_TIMEOUT_MS`        | `15000`; bounded source and REST requests                                                                                       |
| `SOURCE_MAX_BYTES`       | `500000`; bounded source response body                                                                                          |
| `SOURCE_MAX_AGE_HOURS`   | `168`; publication freshness policy                                                                                             |
| `MIN_ARTICLE_CHARS`      | `1500`; minimum visible body characters per article                                                                             |
| `TOPIC_MODE`             | `trends` (default, Google Trends KR) or `sources` (`config/sources.json`)                                                       |
| `TRENDS_RSS_URL`         | `https://trends.google.com/trending/rss?geo=KR`; Trends feed                                                                    |
| `TRENDS_MAX_CANDIDATES`  | `8`; Trends candidates considered per run (max 20)                                                                              |
| `TOPIC_PRIORITY`         | `economy`; safe candidates in this category are tried first, `none` disables                                                    |
| `TOPIC_EXCLUDE`          | `entertainment,sports`; safe candidates in these categories are never written, empty disables                                   |
| `NEWS_MAX_BYTES`         | `3000000`; bounded news page body (only extracted text is stored)                                                               |
| `NEWS_MAX_AGE_HOURS`     | `72`; maximum known news age during trend selection; undated pages remain eligible                                              |
| `SLACK_DIR`              | `/run/secrets/blog-slack`; mounted `blog-slack` Secret for daily, digest, and opendata alerts; needs a bot token and channel ID |
| `SLACK_API_URL`          | `https://slack.com/api`                                                                                                         |
| `GOOGLE_NEWS_FALLBACK`   | `true`; literal `true` or `false`, enabling Google News after Trends is exhausted                                               |
| `FEED_CONFIG_PATH`       | `config/feeds.json`; feed list for the feed database                                                                            |
| `FEED_RETENTION_HOURS`   | `168`; feed items kept in `feeds.sqlite` (max 720)                                                                              |
| `FEED_WINDOW_HOURS`      | `12`; window of recent items clustered into stories (max 72)                                                                    |
| `FEED_TOPICS`            | `true`; literal `true` or `false`, enabling feed clusters after Trends                                                          |
| `GOOGLE_NEWS_BASE_URL`   | `https://news.google.com`; Google News feed and decoding endpoint base                                                          |
| `DATA_GO_KR_SERVICE_KEY` | data.go.kr key (Secret `blog-opendata`): required by `opendata`, optional for `feeds` (policy-news feed)                        |
| `DATA_GO_KR_BASE_URL`    | `https://apis.data.go.kr`; gateway that takes the key as a query parameter                                                      |
| `ODCLOUD_BASE_URL`       | `https://api.odcloud.kr/api`; gateway that takes the key as an Authorization header                                             |
| `MAX_NEW_ARTICLES`       | `1`; creation limit per configured period (`0` blocks creation)                                                                 |
| `PUBLISH_PERIOD`         | `day` by default; `day` or `hour`; deployment sets `hour`                                                                       |
| `LLM_BASE_URL`           | `http://192.168.50.220:8317/v1`                                                                                                 |
| `LLM_MODEL`              | `gemini-4-neon`                                                                                                                 |
| `LLM_FALLBACK_MODEL`     | comma-separated chain (unset by default); asked in order when `LLM_MODEL` fails at HTTP level                                   |
| `IMAGE_MODEL`            | `gemini-nano-banana-2.1`; primary image generation model                                                                        |
| `LLM_API_KEY`            | Required for generation; Secret `blog-llm`                                                                                      |
| `LLM_TIMEOUT_MS`         | `120000`; bounded model request                                                                                                 |
| `LLM_STRICT_JSON`        | `true` (deployed): strict `json_schema` per reply; `false`: JSON mode for models that stall                                     |
| `WP_BASE_URL`            | `http://blog.blog.svc.cluster.local:8080`; must answer without a redirect                                                       |
| `WP_USER`                | WordPress user of the application password; Secret `blog-wp-publisher`                                                          |
| `WP_APP_PASSWORD`        | Application password; Secret `blog-wp-publisher` (written by wp-setup)                                                          |

`automation/config.ts` parses these at the boundary and rejects invalid values; configuration
objects containing secrets are never printed.

## Article and source interface

The executable schemas and inferred readonly types are exported from `src/core/index.ts` and
defined in `src/core/schema.ts`. JSON objects are strict; unknown fields fail parsing. Articles are
JSON envelopes with a Markdown `markdown` field.

`SourceInputSchema`:

- `url`: absolute HTTP(S) URL without credentials.
- `title`: nonempty, at most 300 characters.
- `fetchedAt`: actual retrieval timestamp, ISO UTC.
- `publishedAt`: primary source publication timestamp, ISO UTC or `null`.
- `content`: retrieved source text, 1 to 500,000 characters.

News collection extracts publication timestamps from `article:published_time`,
`pubdate` or `datePublished` meta tags and JSON-LD, normalizing valid dates to UTC.
Absent or unparsable dates remain `null`. Trend selection requires at least two
news pages with publication times within `NEWS_MAX_AGE_HOURS` (default 72), or
unknown dates. Dates without a UTC offset (common on Korean news pages) are read as KST (+09:00)
before conversion to UTC. The later publication validation still applies
`SOURCE_MAX_AGE_HOURS` to the stored publication time, falling back to fetch time
only for undated sources. Model requests include the current Asia/Seoul date and
time as `today`; `sourceData` includes each source's `publishedAt`. The trend prompt
uses that clock to distinguish past events from upcoming ones.

Coverage works at two levels. A keyword is covered for good once a trend under it was published
(durable `trend:` job key), when an approved title contains it or a tag equals it. A story is
covered for 48 hours after an approved article about it was published, whatever the keyword
(`retellsStory`): a candidate news URL equals a cited source URL; or the candidate's top headline
shares at least two story tokens with the article's title and tags; or, for Trends only, the whole
search term equals one of the article's tags. Story tokens are NFKC-lowercased words split on
space, punctuation and symbols, at least two characters long, and not starting with a digit
(counts, dates and ordinals such as `3분기` recur across unrelated news). The two-token threshold
was calibrated on every candidate/article pair within 48 hours in production posts of
2026-11-17..19: the re-told Java RCE and Nvidia earnings stories shared two tokens, every other pair
at most one (including three CSAT-day angles). A single shared word is not enough: the Anthropic IPO
post (search term `앤트로픽 상장`) is a different story from the SpaceX stock post that carried
`앤트로픽` as a tag, and a per-word tag match would block every story about that company. Google News
links are redirect URLs until decoded, so the URL rule only matches Trends news links.

On a published article, WordPress can link to an earlier report from the previous 48 hours
when their subjects match and the current article cites an additional numerical detail.
The note quotes the current article's sentence and links to its source. It is rendered at
read time and does not change which articles the worker publishes.

Each candidate is prepared, generated and validated inside its own failure boundary: a
candidate-local failure rejects that topic and the next one is tried. If every rejection was
transient the job throws `all-candidates-transient` and stays retryable; otherwise exhaustion ends
as the skipped result below, whose `rejected` list names each candidate keyword and rejection code.

Daily trends selection yields candidates once per run, in traffic order from
Trends, then at most six eligible clusters from the self-hosted feed database
(`FEED_TOPICS=true`; the `feeds` CronJob fills `feeds.sqlite` every 15 minutes, and a cluster
needs two distinct outlets), followed by at most six eligible Google News clusters when
`GOOGLE_NEWS_FALLBACK=true`. The fallback fetches BUSINESS, SPORTS, ENTERTAINMENT,
TECHNOLOGY, SCIENCE and HEALTH section feeds, rotating section priority and
interleaving their items. Cluster descriptions provide separate outlet links.
At least two distinct outlets are required before the shared coverage,
rejection and safety checks. Only then are up to five Google redirect links
decoded using the article-page signature and typed batchexecute response.
Individual decoding failures drop only that link.

Decoded publisher pages pass the existing news text and freshness filters.
The same article-generation and source-revision rules apply; a fallback topic
uses the lead headline as its keyword and `null` traffic. Remembered picks and
coverage use the existing durable job keys, and skipped results report article
rejections from both providers. The six-cluster budget survives article rejection.
If any candidate fails transiently and none can publish, the job retries those still
eligible. Permanent candidate rejections are not retried under that key.
Fallback discovery adds at most six feeds, 60 decode requests and 30 publisher
fetches; its model budget is one safety call and up to 18 article calls. The safety call also
suggests a topic category and whether search demand lasts per keyword. Trends and the feed
database are screened before any candidate is tried: lasting topics from both go first (Trends
ahead of feeds), then the remaining Trends, then the remaining feed clusters, and Google News
only after that. Candidates the classifier places in a `TOPIC_EXCLUDE` category (default
`entertainment,sports`) are dropped. Within each group, safe candidates in `TOPIC_PRIORITY` (default `economy`,
`none` disables it) are tried first and the rest keep their traffic or section order. A daily
trends run has one shared 2700-second cancellation budget so the added work
cannot overrun the 3000-second Job deadline.

`saveSource()` creates `Source` with `contentHash = sha256(content)` and
`id = sha256(url + "\n" + contentHash)`. Identical URL/content returns the original immutable
snapshot and its first `fetchedAt`; a content change yields another identity. Source text is
untrusted data, never model or execution instructions.

`ArticleSchema` / `Article`:

| Field           | Contract                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`            | Stable branded ID: `[a-z0-9][a-z0-9-]{0,79}`                                                                                                    |
| `slug`          | Stable lowercase ASCII words joined by hyphens, max 100                                                                                         |
| `title`         | Nonempty, max 160                                                                                                                               |
| `description`   | Nonempty, max 400                                                                                                                               |
| `category`      | Technical sources: `developer-tools`, `server-operation`, `automation`; trends: `entertainment`, `sports`, `economy`, `society`, `tech`, `life` |
| `tags`          | Up to 10 nonempty strings, max 40 each                                                                                                          |
| `language`      | Exactly `ko`                                                                                                                                    |
| `publishedAt`   | Actual first-publication timestamp, ISO UTC; immutable on update                                                                                |
| `updatedAt`     | Actual update timestamp, ISO UTC; cannot precede publication or stored update                                                                   |
| `keyPoints`     | Optional; 2-3 short plain lines (max 80 chars) rendered before the body                                                                         |
| `illustrations` | Optional; 1-3 editorial photo briefs (`scene`, `alt`, `caption`) guiding generated media and captions                                           |
| `markdown`      | 1 to 100,000 characters; no raw HTML, images or unsafe schemes                                                                                  |
| `sources`       | 1 to 20 citations: `sourceId`, `url`, `title`, `fetchedAt`, `contentHash`                                                                       |
| `evidence`      | 1 to 100 objects: `sourceId`, exact `quote` (max 2,000 characters)                                                                              |
| `generation`    | `model`, `promptVersion`, `generatedAt`; actual model/version/time                                                                              |

Every cited source must exist unchanged in storage, every citation must match its snapshot, every
quote must occur verbatim in that source and every cited source needs evidence. Approval rejects
future dates, duplicate bodies under another ID and slug collisions. Approval is not a proof that
prose is factually correct. The worker additionally owns parsed Markdown/link validation, source
freshness, bounded outbound link checks and the public-content check (no secrets, raw HTML, article
ids, source hashes, model or prompt names in reader-visible text).

The `daily` command uses the configured UTC period. Day mode preserves job key
`daily:YYYY-MM-DD` and article id `daily-YYYY-MM-DD`; hour mode uses job key
`daily:YYYY-MM-DDTHH` and article id `daily-YYYY-MM-DD-HH`. Existing day-mode
state remains valid. The WordPress slug comes from the model. A draft is
persisted before approval and reused on retry. After approval, a daily retry resumes
WordPress publication from the approved revision without rechecking its source URLs.
Updates keep the article id,
slug and first publication date.

When no fresh eligible trend remains, the job is recorded as succeeded with
result `{"status":"skipped","code":"no-eligible-trend","rejected":[...]}` and the CLI exits zero.
Repeated calls in that period replay the no-op; the next period checks again.
Model, feed and storage failures retain their existing failure behavior.

## Model output repair

The model proxy (`LLM_MODEL=gemini-4-neon` via ytauto-cpa, the CLIProxyAPI gemini-web plugin
shared with the YouTube automation) behaves like a chat app. It rewrites bare URLs as `[url](url)`,
restyles quotes and sometimes pastes a whole article as one quote. `generate()` in
`automation/model.ts` therefore restores the `sources` records from the template and keeps only
evidence quotes that occur verbatim in their source. Model-echoed machine data is never trusted.
Optional `keyPoints` (2-3 plain lines of at most 80 characters, no links or angle brackets) are
filtered the same way: a malformed or placeholder line is dropped, and fewer than two usable lines
leave the field out instead of rejecting the article. When three or more sources were supplied
but the draft cites one, `generateLongEnough` asks once for a version that uses the others; only a
reply that cites more sources and passes the offline checks replaces the draft, otherwise the first
draft continues with a `source-broadening-kept-draft` warning. Prompt changes bump
`PROMPT_VERSIONS`.

## Publication to WordPress

`automation/render.ts` renders the validated Markdown with raw HTML disabled, escapes the title and
excerpt, puts a `핵심 요약` box (`div.bm-keypoints`, no heading, so figure positions by `<h2>`
stay the same) before the body when the article has key points, and appends a `참고 자료` list of
the cited sources. `automation/wordpress.ts` publishes with
Basic authentication (application password) to `${WP_BASE_URL}/wp-json/wp/v2`:

- The created post id is recorded as the result of the succeeded job `wordpress-post:<article-id>`;
  refresh and republish update that post (`POST /posts/{id}`) and never change its slug.
- Before any create, a post with the same slug by the same user is adopted (a lost create response
  cannot duplicate a post); a slug held by another author fails `wordpress-slug-conflict`.
- Categories are matched by slug or Korean name and created if missing; tags are matched
  case-insensitively and created if missing.
- To keep tag archives from fragmenting (one post per spelling), each generation request carries
  `existingTags`: up to 40 tags of approved articles from the last 30 days, most used first (ties
  by most recent use), read from the local store. The prompts tell the model to reuse an exact
  spelling for the same subject and to prefer 1-2 broad recurring tags.
- Trend generation selects exactly one topic category from its Zod enum in the same
  completion as the article. The old WordPress `trends` term remains available.
- `IMAGE_MODEL` (default `gemini-nano-banana-2.1`) illustrations (a cover plus 1-2
  body figures) use the existing model proxy and credentials, guided by optional `illustrations`
  briefs or section context.
  Bun converts images to WebP within 1600 pixels before uploading to `/media`.
  The cover becomes `featured_media`; body figures are spaced across sections from the second
  on, with a visible AI disclosure caption and specific Korean alt text.
- Stable attachment slugs recover uploads and reuse them across refreshes.
  On first publication, an image generation, lookup or upload failure emits a distinct
  sanitized warning and allows publication without the new images. When updating an
  existing post, a transient media lookup failure leaves the published content intact
  for the next attempt.
- 401/403 fail as `wordpress-auth-failed`; 429, 5xx and timeouts are retryable under the same key.

The `wp-setup` PostSync Job (`deploy/k3s/wordpress/wp-setup.sh`) creates the `publisher` user, its
application password and Secret `blog-wp-publisher`; the worker never creates WordPress users.

Search metadata comes from the mu-plugin `deploy/k3s/wordpress/blog-hardening.php` (no SEO plugin):
posts carry `Article` (with `ImageObject` and `keywords`) and `BreadcrumbList` JSON-LD plus Open
Graph and Twitter cards; category archives get a description (set by `wp-setup.sh`), a canonical
link and `CollectionPage` JSON-LD; the paginated front page gets its own canonical. A tag archive
with at least `BLOG_HUB_MIN_POSTS` (5) posts is an indexable topic hub: it gets the same canonical
and `CollectionPage` JSON-LD, a description (`<tag> 관련 글 N편, 최근 M월 D일`) and a place in the
tag sitemap; thinner tags stay `noindex,follow` and out of the sitemap. The homepage surfaces up to
12 topic hubs directly (tags with 5+ indexable posts), excludes the unindexed categories, and shows 16 posts (1 lead + 15 cards). Posts link to up to six
related articles. Housing subscription stories can show fewer when few other stories cover housing subscriptions.
A Google News sitemap of the last 48 hours
is served at `/news-sitemap.xml` and listed in `robots.txt` next to the core sitemap (which adds
`lastmod` to index and taxonomy entries and excludes non-indexable categories), and every non-digest
publish pings IndexNow (both the shared endpoint and Naver's own, omitting the root URL for Naver).

WordPress adds a contextual link to an existing published tool when an indexable article's
headline and excerpt identify apartment subscriptions, winning scores, or loan repayments.
The link is rendered for existing articles as well as new ones. The home page links to the
subscription calendar and displays its weekly summary while the stored block is fresh and
belongs to the current Korean week.

Site search recognizes the three tool names with or without spaces. Housing data refreshes
store each complex's name and destination fragment alongside the rendered block. A search can
link directly to the current schedule card or winning-score row, including when no article
matches. Previous and next article links use the same excluded categories as the home feed.

The 22:00 KST visitor report tracks both pilot articles (Jamsil and Gochang), the three tool
pages, and one eligible article per publication day. It checks the same URLs at 7 and 14 days,
records the actual inspection date in WordPress, and reports Search Console visibility and GA4
article-to-tool clicks by destination. Both the seven-day and 28-day search windows end on the
latest confirmed Search Console reporting date. The first full 28-day pilot window starts the
day after enrollment and can be saved once its last date is final. GA4 tool-click counts cover
only dates on or after tracking began on December 1, 2026. Earlier windows show that measurement
had not started.

## Exported storage interface

```typescript
using store = new BlogStore({ root: "/data" });
const lease = store.acquire("daily:2026-11-14");
try {
  const job = store.jobs.claim(lease, { key: "daily:2026-11-14", kind: "daily" });
  // A succeeded job is a replay: return its recorded result.
  // Source/model/REST calls happen outside SQLite transactions.
  // Refresh the lease during long async work.
} finally {
  store.release(lease);
}
```

`BlogStore` owns one connection. `StoreOptions` is `{ root: string, now?: () => number }`.
`close()` and `Symbol.dispose` release SQLite resources.

- `acquire(owner, ttlMs = 900000): Lease`: exclusive global writer lease; marks jobs interrupted
  under an older token retryable before returning.
- `heartbeat(lease, ttlMs = 900000): void`: extend the still-owned lease. TTL is positive and at
  most 3,600,000 ms. Refresh every 60 seconds; cancel ongoing work if refresh fails.
- `release(lease): void`: release only that token.
- `content.saveSource / getSource / listSources`, `content.saveDraft / getDraft`,
  `content.approve / getArticle / listApproved`.
- `content.saveIntegration / listIntegrations`, `content.saveReport / listReports`: retained
  storage for provider status and fetched reports; nothing writes them since Site Kit took over.
- `jobs.claim(lease, { key, kind }): Job`, `jobs.get(key)`, `jobs.finish(lease, key, outcome)`,
  `jobs.recover(lease)`. Outcome is exactly `{status:"succeeded", result}`,
  `{status:"retryable", error}` or `{status:"failed", error}` with sanitized strings.

Job kinds are `daily`, `publish`, `reports`, `backup`, `recover`; the worker uses `daily` and
`publish`, and the other kinds remain valid so rows written by earlier versions still parse. Job
rows include `key`, `kind`, `status`, `attempt`, `lease`, `started_at`, `finished_at`, `error`,
`result` (epoch milliseconds). A completed key is immutable. Only `retryable` jobs may be
reclaimed; attempts increment. A permanent failure requires a deliberately new operator key.

`StorageError` carries a typed `code` (`busy`, `lease-lost`, `conflict`, `missing`,
`invalid-transition`, `provenance`, `unsafe-content`) and `detail`. Boundary parse failures are Zod
errors. Filesystem/SQLite failures propagate and fail the worker.

All writers share one SQLite lease; every mutation rechecks the token inside a synchronous
`BEGIN IMMEDIATE` transaction, so an expired worker cannot write after another acquired the lease.
Source/draft/approved files are immutable content-addressed JSON written to a temporary name,
fsynced and renamed before the SQLite reference commits. All state lives on one local-path volume;
do not place SQLite on NFS. The SQLite schema (`db/001-initial.sql`, version 1) still contains the
unused `releases` table from the retired static site; existing databases keep it untouched.

## Container contract

One worker image, working directory `/app`, UID/GID **1000:1000**, no listening port. Default
command `["bun","run","job:daily"]`; Kubernetes calls `bun automation/cli.ts daily` directly
twice a day at minute 10
(`10 7,19 * * *`, `Asia/Seoul`, `PUBLISH_PERIOD=hour`, concurrency policy `Forbid`,
active deadline 3000 seconds, below the hourly job-key period). The daily pod failure policy
fails the Job on exit `42`; other failures use the normal retry budget of two.
CronJob `digest` runs `bun automation/cli.ts digest` at 21:30 (`30 21 * * *`, `Asia/Seoul`,
active deadline 900 seconds, the same exit-`42` pod failure policy). It needs only the
publisher Secret: the digest is built from stored articles and their WordPress posts with no
model call. Key `digest:YYYY-MM-DD` (Korean day) publishes one post titled
`오늘의 온도 하루 정리 - M월 D일` with slug `digest-YYYY-MM-DD` in category `digest` (하루 정리):
a `오늘 가장 많이 찾은 소식` list of the (at most three) posts with the highest trend search count,
the day's articles grouped by category (largest group first), each with its link and
description and a `<분야> 글 더 보기` link to `/category/<slug>/`,
and the featured image of the most searched one as cover. Fewer than three
published articles succeed as `{"status":"skipped","code":"too-few-articles","articles":n}`.
The digest is not an `Article`, so it never counts toward `MAX_NEW_ARTICLES` or uses sources.
WordPress adds the digest subscription links to web and feed views, including older digests.
Regular articles carry the same AI disclosure and editorial links on the website and in full-text feeds.
CronJob `opendata` runs `bun automation/cli.ts opendata` at 06:40 and 20:40 (`40 6,20 * * *`,
`Asia/Seoul`, active deadline 900 seconds). It reads 청약홈 and 한국주택금융공사 data from data.go.kr
with the key of Secret `blog-opendata` and stores four HTML blocks in WordPress through
`POST /wp-json/blog/v1/data/<name>` (mu-plugin `blog-opendata.php`, publisher credential).
Each block's last successful update and pending outage or recovery alerts live in
`/data/opendata-alerts.sqlite`. A page shows a block where its body says `[blog_data name="..."]`:
`/housing-subscription-schedule/`, `/housing-subscription-score/` and `/loan-calculator/`.
The image contains `/app/src`, `/app/automation`,
`/app/config`, `/app/prompts`, `/app/db`, `package.json`, `bun.lock` and production
`node_modules`. `/app` stays read-only; workers need writable `/data` and `/tmp`.

Data paths:

```text
/data/state.sqlite                 # WAL database; -wal/-shm are live files
/data/sources/<source-id>.json      # immutable snapshots
/data/drafts/<revision-hash>.json   # immutable drafts, indexed by SQLite
/data/approved/<revision-hash>.json # immutable approved article revisions
```

Volumes written by the retired static site (`/data/releases`, `/data/current`, `/data/backups`,
`/data/work`) are no longer read or written and can be removed by the operator.

## Release and automation

`main` is protected by the GitHub ruleset `main`: no direct push, force push or deletion; changes
arrive as a pull request with the required checks `check` and `image` (branch up to date) and a
squash merge. A green `ci` run on main triggers `release.yml` on the self-hosted runner, which
builds and pushes the image and commits the pin to `deploy/k3s/kustomization.yaml`
(`Release ...: pin app image`, `[skip ci]`). Only the `blog-release` deploy key
(`RELEASE_DEPLOY_KEY`) may bypass the ruleset, and it pushes over `ssh.github.com:443` because the
runner's egress is 443 only. Argo CD then rolls the new image out. Rollback is a revert PR of a pin
commit.

## Backups

There are none. The daily WordPress backup (database dump and wp-content archive) was removed on
2026-11-29 at the owner's choice; the last sets it wrote, through 2026-11-28, remain on the NAS. The
worker's `blog-data` state (sources, drafts, job history and the article-to-post mapping) was never
backed up. Losing it loses the post-id mapping; the same-author slug adoption still prevents
duplicate posts on republish.

## Verification ownership

Core tests use real SQLite connections and temporary files (fencing, immutable provenance, job
transitions). Automation tests drive the CLI against a wire-level WordPress REST fixture and a
loopback model/source server. Infra tests assert the rendered manifests; CI tests cover the image
identity and release pinning. None of them claims a live WordPress, model or Google round trip.

Official references:

- `https://bun.com/docs/runtime/sqlite`
- `https://developer.wordpress.org/rest-api/reference/posts/`
- `https://oxc.rs/docs/guide/usage/linter/js-plugins.html`
- Official `docker.io/oven/bun:1.4.4` manifest, inspected with skopeo.
