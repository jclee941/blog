# Automated blog architecture

blog.jclee.me ("오늘의 온도", a Korean news explainer blog with a warm serif theme) is a WordPress
site (theme GeneratePress, plugin Site Kit by Google) running in the k3s namespace `blog`
(`deploy/k3s`, see `ops/README.md`). This repository additionally ships the automated writer: a Bun
worker that picks a trending Korean topic (Google Trends KR, own feed clusters, and optionally
Google News), collects the news pages behind it, generates one grounded Korean article per
configured period (`deploy/k3s/worker.env` and `deploy/k3s/jobs.yaml`), validates it, generates a
featured image and in-body illustrations and publishes it through the WordPress REST API. Content
state is runtime data on the `blog-data` volume, never a Git checkout. No production articles or
synthetic source snapshots ship in the repository.

Search Console, Analytics and AdSense are connected in wp-admin through Site Kit; the worker has no
Google settings or credentials.

## Runtime and dependency pins

Exact runtime, package, toolchain, and base-image pins live solely in `package.json`, `bun.lock`,
`Dockerfile`, `.github/workflows/ci.yml`, and `deploy/k3s/*.yaml` (enforced by
`tests/ci/pins.test.ts` and `tests/ci/workflows.test.ts`).

Bun supplies SQLite, the test runner (`bunfig.toml` enforces `randomize = true`), TypeScript
checking, formatting and Markdown rendering; do not install parallel packages for them.

## Commands

Run from the repository root or `/app` in the image:

| Command                                     | Behavior                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------- |
| `bun install --frozen-lockfile`             | Reproducible dependency installation                                          |
| `bun run check`                             | Strict types of core + core tests, then automation + its tests                |
| `bun run check:core`                        | Core and core-test strict type checking                                       |
| `bun run check:types`                       | All TypeScript in the repository                                              |
| `bun run lint`                              | Type-aware oxlint, warnings treated as failures                               |
| `bun run format:check`                      | Bun formatter, using `.oxfmtrc.json`                                          |
| `bun run test`                              | Every test suite (`core`, `automation`, `ci`, `infra`, `domain`, `wordpress`) |
| `bun run job:daily`                         | Collect, generate, validate, approve and publish at most one article          |
| `bun run job:digest [YYYY-MM-DD]`           | Publish the Korean day's digest post (today when omitted)                     |
| `bun run job:feeds`                         | Collect `config/feeds.json` into `feeds.sqlite`                               |
| `bun run job:opendata`                      | Build the public data blocks from data.go.kr and store them in WordPress      |
| `bun run worker publish <article-id> [key]` | Validate and publish a stored draft                                           |
| `bun run worker refresh <article-id> <key>` | Regenerate an existing article from current sources, same post                |

`.cicd/check.sh` runs check, check:types, lint, format:check and test; `.cicd/wordpress-check.sh`
validates WordPress PHP/Apache/setup scripts inside containers; `.cicd/build.sh` builds and
smoke-tests the worker image. `automation/README.md` documents worker configuration and failure codes.

CLI work exits nonzero on missing model or WordPress configuration, validation failure, corrupt
storage or a failed REST call, ending with a sanitized `{"status":"failed","code":...}` line.
Unknown errors also print a bounded, redacted error name and message before that line.
Transient failures persist as `retryable` and exit `1`. A failure recorded as `failed` exits `42`;
so does a replay of that key, which reports `job-already-failed`.
A successful idempotent replay returns the original job result without creating another post.

## Environment contract (worker)

Authoritative keys and defaults live in `automation/config.ts` (`EnvSchema`, `ENV_KEYS`), deployment
overrides live in `deploy/k3s/worker.env` and `deploy/k3s/jobs.yaml`, and the complete key-by-role
operator table lives in `automation/README.md` (`tests/infra/config-contract.test.ts` and
`tests/infra/docs.test.ts` enforce consistency). Configuration objects containing secrets are never
printed.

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
news pages with publication times within `NEWS_MAX_AGE_HOURS`, or unknown dates.
Dates without a UTC offset (common on Korean news pages) are read as KST (+09:00)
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

Each candidate is prepared, generated and validated inside its own failure boundary
(`automation/boundary.ts` and `automation/candidates.ts`): a candidate-local failure rejects that
topic and the next one is tried. If every rejection was transient the job throws
`all-candidates-transient` and stays retryable; otherwise exhaustion ends as a skipped result naming
each rejected keyword and code. Trends, self-hosted feed clusters (`FEED_TOPICS`, `feeds.sqlite`
fed by `blog-feeds` from `config/feeds.json`), and optional Google News clusters
(`GOOGLE_NEWS_FALLBACK`) share the same safety classifier (`prompts/trend-safety.md`), policy
press-release enrichment (`automation/policy-release.ts`), freshness filters, `TOPIC_REQUIRE_LASTING`,
`TOPIC_PRIORITY`, and `TOPIC_EXCLUDE` filtering under the `RUN_BUDGET_MS.daily` cancellation budget.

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

The `daily` command keys by `PUBLISH_PERIOD` (`deploy/k3s/worker.env`). Day mode uses the Korean
calendar date (`kstDay`, `daily:YYYY-MM-DD` and article id `daily-YYYY-MM-DD`); hour mode uses UTC
`daily:YYYY-MM-DDTHH` and `daily-YYYY-MM-DD-HH`. The WordPress slug comes from the model. A draft is
persisted before approval and reused on retry. After approval, a daily retry resumes
WordPress publication from the approved revision without rechecking its source URLs.
Updates keep the article id, slug and first publication date.

When no fresh eligible trend remains, the job is recorded as succeeded with
result `{"status":"skipped","code":"no-eligible-trend","rejected":[...]}` and the CLI exits zero.
Repeated calls in that period replay the no-op; the next period checks again.
Model, feed and storage failures retain their existing failure behavior.

## Model output repair

The model gateway configured in `deploy/k3s/worker.env` behaves like a chat app: it rewrites bare
URLs as `[url](url)`, restyles quotes and sometimes pastes a whole article as one quote.
`generate()` in `automation/model.ts` therefore restores the `sources` records from the template
and keeps only evidence quotes that occur verbatim in their source. Model-echoed machine data is
never trusted. Optional `keyPoints` (2-3 plain lines of at most 80 characters, no links or angle
brackets) are filtered the same way: a malformed or placeholder line is dropped, and fewer than two
usable lines leave the field out instead of rejecting the article. When three or more sources were
supplied but the draft cites one, `generateLongEnough` asks once for a version that uses the others;
only a reply that cites more sources and passes the offline checks replaces the draft, otherwise the
first draft continues with a `source-broadening-kept-draft` warning. `promptVersion` hashes the
contents of `prompts/*.md` automatically via `promptsHash`.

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
- Categories match strictly by slug against the terms synced by `wp-setup.sh` (`BLOG_CATEGORIES`;
  missing terms fail permanently with `wordpress-category-missing`). Tags match case-insensitively
  and are created if missing.
- To keep tag archives from fragmenting (one post per spelling), each generation request carries
  `existingTags`: up to 40 tags of approved articles from the last 30 days, most used first (ties
  by most recent use), read from the local store. The prompts tell the model to reuse an exact
  spelling for the same subject and to prefer 1-2 broad recurring tags.
- Trend generation selects one topic category from `TopicCategorySchema` in the same
  completion as the article. The legacy `trends` term remains unindexed for old archives.
- `IMAGE_MODEL` (`deploy/k3s/worker.env`) generates a cover plus 1-2 body figures via the shared
  gateway (`automation/images.ts` and `automation/image-provider.ts`), guided by optional
  `illustrations` briefs or section context. Bun converts images to WebP before uploading to `/media`.
  The cover becomes `featured_media`; body figures are spaced across sections from the second
  on, with a visible AI disclosure caption and specific Korean alt text.
- Stable attachment slugs recover uploads and reuse them across refreshes.
  On first publication, an image generation, lookup or upload failure emits a distinct
  sanitized warning and allows publication without the new images. When updating an
  existing post, a transient media lookup failure leaves the published content intact
  for the next attempt.
- 401 fails as `wordpress-auth-failed` and 403 as `wordpress-forbidden`; 429, 5xx and timeouts are
  retryable under the same key.

The `wp-setup` PostSync Job (`deploy/k3s/wordpress/wp-setup.sh`) creates the `publisher` user, its
application password and Secret `blog-wp-publisher`; the worker never creates WordPress users.

Search metadata and taxonomy rules come from `deploy/k3s/wordpress/blog-hardening.php` (no SEO plugin):
posts carry `Article` (with `ImageObject` and `keywords`) and `BreadcrumbList` JSON-LD plus Open
Graph and Twitter cards; category archives get a description (synced by `wp-setup.sh` from
`BLOG_CATEGORIES`), a canonical link and `CollectionPage` JSON-LD; the paginated front page gets its
own canonical. A tag archive with at least `BLOG_HUB_MIN_POSTS` indexable posts is an indexable topic
hub with the same canonical, `CollectionPage` JSON-LD and a place in the tag sitemap; thinner tags
stay `noindex,follow`. The homepage and feeds exclude unindexed categories in `BLOG_CATEGORIES`, and
related posts link to up to six related articles (using `blog_finance_intent()` / `bm_is_housing_post()`
for housing-subscription context). The root `/wp-sitemap.xml` serves a single URL set from WordPress
providers while all entries fit on one page. Larger sets use the core index. Child sitemaps stay
available in either mode. The former news sitemap returns 410. Public posts and data changes notify
IndexNow and queue GSC Sitemaps submission (`blog-analytics.php`).

After a template change, PostSync compares anonymous origin responses for the homepage, tools
and their related guides. It stores hashes of the search metadata, content and links. The first
run establishes an IndexNow baseline. Later changes queue the affected public URLs after the edge
cache window. The shared endpoint accepts homepage changes, and Naver receives only non-root URLs.
The regular visitor report checks the GSC registration and compares public sitemap entries with
the last accepted submission. A missing registration or an unsent change uses the existing
submission queue. Pending submissions, API errors and unindexed URLs do not cause repeat requests.

WordPress links indexable housing/loan articles to the matching tool page via `blog_finance_intent()`,
renders `blog-magazine.css` from `blog-wordpress-assets` via Apache `Alias`, and links homepage and
search traffic directly to `/housing-subscription-schedule/`, `/housing-subscription-score/`, and
`/loan-calculator/`. The homepage links to the nearest application dates in the current schedule
and includes data changes in its sitemap modification time. Older housing articles without a
matching current notice point to the schedule before the article text.

The nightly visitor report (`blog-visitors` CronJob, `/scripts/visitors.php`) tracks pilot articles,
the homepage, tool pages, and sampled articles using Search Console visibility and GA4 article-to-tool
click counts (`blog-analytics.php`), sending the summary to Slack. URL Inspection supplies the index
verdicts. The homepage and tools share the inspection budget with article checkpoints and samples.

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
command `["bun","run","job:daily"]`. `deploy/k3s/jobs.yaml` runs the scheduled worker CronJobs
(`blog-daily`, `blog-digest`, `blog-feeds`, `blog-opendata` — schedules and deadlines live in
`AGENTS.md` `## SCHEDULED JOBS`) with `concurrencyPolicy: Forbid` and exit-`42` pod failure policy
on article writers.

- `digest`: builds one post per Korean day (`digest:YYYY-MM-DD`) when at least `MIN_DIGEST_ARTICLES`
  exist (`too-few-articles` otherwise) and sends the Slack day summary. Not an `Article`.
- `feeds`: refreshes `/data/feeds.sqlite` from `config/feeds.json` without a model call or writer lease.
- `opendata`: fetches 청약홈 and 한국주택금융공사 datasets from data.go.kr, stores `BLOG_DATA_BLOCKS`
  into WordPress for `[blog_data name="..."]` shortcodes, and persists alert state in
  `/data/opendata-alerts.sqlite` (`automation/opendata-alerts.ts`).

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
loopback model/source server, plus opendata HTML-to-PHP contract assertions. Infra tests assert the
rendered manifests, env/cadence contracts, and documentation single-source invariants; CI tests cover
the image identity, version pins, release pinning, merge train, and retired symbols. WordPress tests
execute the mu-plugins, PHP unit cases, Apache configuration, and setup scripts inside pinned
WordPress containers.

Official references:

- `https://bun.com/docs/runtime/sqlite`
- `https://developer.wordpress.org/rest-api/reference/posts/`
- `https://oxc.rs/docs/guide/usage/linter/js-plugins.html`
- Official pinned Bun image manifest, inspected with skopeo.
