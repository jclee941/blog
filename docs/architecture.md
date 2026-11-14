# Automated blog foundation

This is one Astro static package running on Bun 1.4.4. Content is runtime data,
not a Git checkout. No production articles or synthetic source snapshots ship
in the repository. Website pages and worker/server entrypoints are implemented
by their respective lanes against this contract.

## Runtime and dependency pins

| Dependency                      | Exact version |
| ------------------------------- | ------------- |
| Bun runtime and package manager | 1.4.4         |
| Astro                           | 7.4.12        |
| Zod                             | 4.6.7         |
| ky                              | 2.2.0         |
| @astrojs/check                  | 0.9.12        |
| @types/bun                      | 1.4.4         |
| oxlint                          | 1.89.0        |
| oxlint-tsgolint                 | 7.0.2005      |

The actual Bun resolver generated `bun.lock`. Bun supplies SQLite, test runner,
TypeScript checking and formatting; do not install a parallel SQLite driver,
test framework or formatter. Astro is explicitly executed with `bun --bun`
because its declared Node engine is `>=22.23.4`; the installed Node 24.21.0
must not be used as a substitute runtime.

Verified upstream image:
`docker.io/oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d`.
Registry inspection selected Linux amd64. The packaging lane must test the
actual image and retain all runtime build dependencies and application source.

## Commands and ownership

Run from the repository root or `/app` in the image:

| Command                             | Behavior / implementation owner                       |
| ----------------------------------- | ----------------------------------------------------- |
| `bun install --frozen-lockfile`     | Reproducible dependency installation                  |
| `bun run test:core`                 | Real temporary SQLite/filesystem foundation tests     |
| `bun run check:core`                | Core and core-test strict type checking               |
| `bun run check:types`               | All TypeScript, including worker and config           |
| `bun run lint`                      | Type-aware oxlint, warnings treated as failures       |
| `bun run format:check`              | Bun formatter, using `.oxfmtrc.json`                  |
| `bun run test`                      | All lane tests                                        |
| `bun run check`                     | Core types then Astro check; site lane required       |
| `bun run build`                     | Astro static build; site lane required                |
| `bun run dev`                       | Astro development server, port 4321                   |
| `bun run start`                     | `automation/server.ts`; automation lane required      |
| `bun run job:daily`                 | `automation/cli.ts daily`; automation lane required   |
| `bun run job:reports`               | `automation/cli.ts reports`; automation lane required |
| `bun run job:backup`                | `automation/cli.ts backup`; automation lane required  |
| `bun run recover`                   | `automation/cli.ts recover`; automation lane required |
| `bun run worker publish <draft-id>` | Validate and publish a stored draft                   |

CLI work must exit nonzero on missing model configuration, validation failure,
corrupt storage, or failed build. Classified transient failures persist as
`retryable`; permanent failures persist as `failed`. A successful idempotent
replay returns the original job result without creating an article.
Reporting an integration as `disabled` or `not-configured` is an explicit
persisted status, never a fabricated successful API response.

## Environment contract

| Variable                   | Default / meaning                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `SITE_URL`                 | `https://blog.jclee.me`; canonical site origin                                      |
| `BLOG_DATA_DIR`            | `/data`; absolute local persistent storage root                                     |
| `BLOG_INITIAL_SITE`        | `/app/dist`; credential-free initial static site                                    |
| `PORT`                     | `8080`; HTTP server listens on `0.0.0.0`                                            |
| `BLOG_ARTICLES_FILE`       | Unset for initial build; absolute JSON snapshot file for a release                  |
| `BLOG_BUILD_OUT`           | `dist`; release builder supplies `Build.outputDir`                                  |
| `BLOG_BUILD_CACHE`         | `./.astro`; release builder supplies an isolated writable cache                     |
| `SOURCE_CONFIG_PATH`       | `/app/config/sources.json`; automation-owned source allow-list                      |
| `HTTP_TIMEOUT_MS`          | `15000`; bounded source/report requests                                             |
| `SOURCE_MAX_BYTES`         | `500000`; bounded source response body                                              |
| `SOURCE_MAX_AGE_HOURS`     | `168`; automation publication freshness policy                                      |
| `MAX_NEW_ARTICLES`         | `1`; daily creation limit                                                           |
| `LLM_BASE_URL`             | `http://ytauto-cpa.youtube.svc.cluster.local:8317/v1`                               |
| `LLM_MODEL`                | `gemini-4-argon-high`; candidate verified by prior platform discovery               |
| `LLM_API_KEY`              | Required for generation; blog-specific Secret, never a shared app key               |
| `LLM_TIMEOUT_MS`           | `120000`; bounded model request                                                     |
| `GOOGLE_CLIENT_ID`         | Optional configured Google OAuth client                                             |
| `GOOGLE_CLIENT_SECRET`     | Secret; optional until consent/integration configured                               |
| `GOOGLE_REFRESH_TOKEN`     | Secret issued after actual user consent                                             |
| `SEARCH_CONSOLE_SITE_URL`  | Exact verified property, e.g. `sc-domain:blog.jclee.me`                             |
| `ADSENSE_ACCOUNT_ID`       | Real report account, e.g. the API's `accounts/...` resource                         |
| `ADSENSE_PUBLISHER_ID`     | Real approved `ca-pub-...` ID; absent by default; a valid ID also serves `/ads.txt` |
| `GOOGLE_SITE_VERIFICATION` | Search Console meta token (`[A-Za-z0-9_-]{10,100}`); empty emits no meta tag        |
| `ADSENSE_ENABLED`          | `false`; site emits no ad scripts unless explicitly enabled with a valid real ID    |

The core only reads `BLOG_ARTICLES_FILE` in `loadBuildArticles()`. Astro config
reads the site/build variables. The automation lane parses operational
variables and rejects invalid values; do not print configuration objects
containing secrets. Google report storage accepts only fetched numeric data;
AdSense reports must remain at the dimensions actually supplied by its API,
without invented per-article attribution. Ad configuration is a build-time
input, so a configuration change requires a new static release.

## Article and source interface

The authoritative executable schemas and inferred readonly types are exported
from `src/core/index.ts` and defined in `src/core/schema.ts`. JSON objects are
strict; unknown fields fail parsing. Persist articles as JSON envelopes with
a Markdown `markdown` field, not YAML frontmatter or MDX.

`SourceInputSchema`:

- `url`: absolute HTTP(S) URL without credentials.
- `title`: nonempty, at most 300 characters.
- `fetchedAt`: actual retrieval timestamp, ISO UTC.
- `publishedAt`: primary source publication timestamp, ISO UTC or `null`
  when the source does not establish one.
- `content`: retrieved source text, 1 to 500,000 characters.

`saveSource()` creates `Source` with `contentHash = sha256(content)` and
`id = sha256(url + "\n" + contentHash)`. Both are lowercase hexadecimal.
Repeated collection of identical URL/content returns the original immutable
snapshot and its first `fetchedAt`. A content change yields another identity.
The collector owns canonical URL selection, allow-list checks, redirect/SSRF
limits, HTTP bounds and freshness. Source text is untrusted data, never model
or execution instructions.

`ArticleSchema` / `Article`:

| Field         | Contract                                                                      |
| ------------- | ----------------------------------------------------------------------------- |
| `id`          | Stable branded ID: `[a-z0-9][a-z0-9-]{0,79}`                                  |
| `slug`        | Stable lowercase ASCII words joined by hyphens, max 100                       |
| `title`       | Nonempty, max 160                                                             |
| `description` | Nonempty, max 400                                                             |
| `category`    | `developer-tools`, `server-operation`, or `automation`                        |
| `tags`        | Up to 10 nonempty strings, max 40 each                                        |
| `language`    | Exactly `ko`                                                                  |
| `publishedAt` | Actual first-publication timestamp, ISO UTC; immutable on update              |
| `updatedAt`   | Actual update timestamp, ISO UTC; cannot precede publication or stored update |
| `markdown`    | 1 to 100,000 characters; no raw HTML, images or unsafe schemes                |
| `sources`     | 1 to 20 citations: `sourceId`, `url`, `title`, `fetchedAt`, `contentHash`     |
| `evidence`    | 1 to 100 objects: `sourceId`, exact `quote` (max 2,000 characters)            |
| `generation`  | `model`, `promptVersion`, `generatedAt`; actual model/version/time            |

Every cited source must exist unchanged in storage, every citation must match
its snapshot, every quote must occur verbatim in that source, and every cited
source needs evidence. Publication rejects future article dates, duplicate
article bodies under another ID, and URL collisions. Approval is not a proof
that prose is factually correct. The automation lane additionally owns parsed
Markdown/link validation, source freshness, factual support checks and bounded
outbound link checking. The renderer must disable raw HTML and must never
interpret Markdown as MDX or executable source.

For crash-safe daily generation use `daily:YYYY-MM-DD` in UTC as the job key
and `daily-YYYY-MM-DD` as the new article ID. Persist a draft before approval.
On retry read that draft/approved article before generating another.
Update an existing article by its established ID and preserve slug and first
publication date. Core approval is idempotent for identical documents.

## Exported storage interface

```typescript
using store = new BlogStore({ root: "/data" });
const lease = store.acquire("daily:2026-11-14");
try {
  const job = store.jobs.claim(lease, { key: "daily:2026-11-14", kind: "daily" });
  // A succeeded job is a replay: return its recorded result.
  // Fetch/model/build calls happen outside SQLite transactions.
  // Refresh the lease during long async work.
} finally {
  store.release(lease);
}
```

`BlogStore` owns one connection. `StoreOptions` is `{ root: string, now?: () =>
number }`; `now` exists for deterministic time policy tests. `close()` and
`Symbol.dispose` release SQLite resources.

- `acquire(owner, ttlMs = 900000): Lease`: exclusive global writer lease;
  recovers releases and interrupted jobs before returning.
- `heartbeat(lease, ttlMs = 900000): void`: extend the still-owned lease.
  TTL must be positive and at most 3,600,000 ms. Refresh every 60 seconds
  during long async calls/builds; cancel ongoing work if refresh fails.
- `release(lease): void`: release only that token; a stale token cannot
  release its replacement.
- `backup(lease): string`: returns a completed consistent backup directory.
- `content.saveSource(lease, unknown): Source`, `getSource(SourceId): Source
  | null`, `listSources(): readonly Source[]`.
- `content.saveDraft(lease, unknown): Article`, `getDraft(ArticleId): Article
  | null`.
- `content.approve(lease, unknown): Article`, `getArticle(ArticleId): Article
  | null`, `listApproved(): readonly Article[]`.
- `content.saveIntegration(lease, unknown): void`, `listIntegrations()`.
  `IntegrationSchema`: provider `search-console|adsense`, status
  `disabled|not-configured|ready|failed`, `checkedAt`, sanitized `detail`.
- `content.saveReport(lease, unknown): Hash`, `listReports()`.
  `ReportSchema`: provider, `periodStart`/`periodEnd` as ISO dates, `fetchedAt`,
  string-valued `dimensions`, finite numeric `metrics`. Provider + period +
  sorted dimensions is the upsert identity; re-fetch updates one report.
- `jobs.claim(lease, { key, kind }): Job`; kinds are `daily`, `publish`,
  `reports`, `backup`, `recover`.
- `jobs.get(key): Job | null`.
- `jobs.finish(lease, key, outcome): Job`; outcome is exactly
  `{status:"succeeded", result:string}`, `{status:"retryable", error:string}`,
  or `{status:"failed", error:string}`. Persist sanitized messages only.
- `jobs.recover(lease): void`: interrupt running jobs owned by old tokens.
  `acquire` calls this automatically.
- `releases.begin(lease): Build`: freezes the approved catalog and creates
  `{id, directory, articlesPath, outputDir}`.
- `releases.prepare(lease, ReleaseId): Release`: verify required files and
  snapshot hash, reject public symlinks/hidden files, fsync and seal output.
- `releases.promote(lease, ReleaseId): Release`: atomic public switch.
  Repeating promotion of the same active release is idempotent.
- `releases.recover(lease): Release | null`, `active(): Release | null`,
  `get(ReleaseId): Release | null`.

Job rows include `key`, `kind`, `status`, `attempt`, `lease`, `started_at`,
`finished_at`, `error`, `result`. Timestamps in SQLite job/release rows are
epoch milliseconds. A completed key is immutable. Only `retryable` jobs may
be reclaimed; attempts increment. A permanent failure requires a deliberately
new operator key. A running job cannot be claimed twice.

Release rows include `id`, `status`, `created_at`, `manifest` (serialized JSON
or null), `articles_hash`. States are `building`, `prepared`, `active`,
`retired`, `aborted`. There is at most one SQLite active row.

`StorageError` carries typed `code` and `detail`; codes are `busy`,
`lease-lost`, `conflict`, `missing`, `invalid-transition`, `provenance`,
`unsafe-content`, `corrupt-release`. Boundary parse failures are Zod errors.
Filesystem/SQLite operational failures propagate and must fail the worker.
No source lane should issue SQL or mutate core-owned data files directly.

## Publication and recovery invariant

SQLite cannot atomically commit an unrelated filesystem rename. The public
pointer therefore owns publication truth, while SQLite records durable
preparation intent and reconciles after a crash.

1. Source/draft/approved files are immutable content-addressed JSON. A file is
   written to a unique temporary name, fsynced, renamed and its parent fsynced
   before its SQLite reference commits. A crash can create an unreferenced
   file, but cannot commit a reference to an incomplete file.
2. `begin` freezes the exact approved article array into
   `/data/work/<id>/articles.json` and stores its hash. Subsequent approval
   cannot silently alter this build's inputs.
3. The worker runs an isolated Astro build with `BLOG_ARTICLES_FILE` and
   `BLOG_BUILD_OUT` from `Build`. The core does not invoke Astro.
4. `prepare` checks the frozen input, required output files, public tree
   structure and hashes. It writes a manifest, fsyncs files/directories,
   renames the work directory to `/data/releases/<id>`, fsyncs both parents,
   then commits `prepared` and the manifest in SQLite.
5. `promote` holds `BEGIN IMMEDIATE`, checks the lease and manifest, creates a
   relative temporary symlink, and atomically renames it over `/data/current`.
   It fsyncs `/data` before committing the new active row and retiring the old.
6. If the process dies before pointer rename, the old site remains public.
   If it dies after durable pointer rename but before SQLite commit, the
   pointer names a complete prepared release and SQLite may still name the
   prior active release. The next `acquire` verifies that release and rolls
   SQLite forward to the pointer. Repeated recovery is idempotent.
7. Building/prepared releases not selected by the pointer become `aborted`.
   Interrupted jobs become `retryable`. A missing/corrupt active release
   fails closed; recovery does not guess or publish another directory.

All mutating operations share a single SQLite lease, including daily,
manual publishing, reports and backup. Every mutation rechecks the token
inside a synchronous `BEGIN IMMEDIATE` transaction. Lease expiry permits
recovery but never lets an old async builder promote: it has a different
token, and pointer rename happens inside the same fenced transaction.
Kubernetes `concurrencyPolicy: Forbid` is useful but is not this correctness
mechanism because different CronJobs do not share that policy.

The supported failure model is process termination or machine restart on a
local POSIX filesystem honoring SQLite FULL durability, fsync and atomic
same-filesystem rename. All state must share one local-path volume. Do not
place active SQLite or content on NFS. Do not modify published release files.
No automatic pruning ships; retained releases and immutable revisions must
remain available for recovery and backups.

## Site/build interface

Astro server-side pages import `loadBuildArticles` from
`src/core/releases.ts` (or the public barrel under Bun). It parses
`BLOG_ARTICLES_FILE` as an array of `Article`. Unset means an empty catalog:
render the real publication identity and editorial pages, not fake posts.
Avoid importing the core into browser bundles.

Required output:

- `/index.html`, `/404.html`.
- `/about/index.html` (about and editorial policy), `/privacy/index.html`.
- `/category/developer-tools/index.html`,
  `/category/server-operation/index.html`, `/category/automation/index.html`.
- `/articles/<slug>/index.html` for every approved snapshot article.
- `/rss.xml`, `/sitemap.xml`, `/robots.txt`.

The site owns responsive Korean reading design, escaped source citations,
real publication/update dates, RSS/sitemap serialization and ad gating.
Empty categories/RSS are valid; production sample posts are not.

The worker must build in a writable isolated project, not change `/app`:
copy `astro.config.ts`, `package.json`, `tsconfig.json`, `src`, `public` and
`db` into `/data/work/<release-id>.project`, and symlink its `node_modules`
to `/app/node_modules`. Set the three build environment paths to absolute
paths from `Build` (cache inside the isolated project), then run
`bun run build` there. The project directory is separate from the core's
release directory and may be removed after the build. Source snapshots,
drafts, secrets and database files are never copied into public output.

### Rebuild on deploy and configuration change

The image's `/app/dist` is served only before the first release exists, so a
new image or a changed site setting would otherwise stay invisible until the
next article is published. `bun run job:rebuild` (`automation/cli.ts rebuild`)
closes that gap. It takes the shared writer lease, runs `begin` on the
currently approved articles, builds them with the current code and
environment, then calls `prepare` and `promote`. It makes no model or source
calls. Zero approved articles still produce a full editorial release.

Every worker build writes `build-identity` beside `articles.json`, outside
`public/`, so `prepare` moves it into `/data/releases/<id>/` and it is never
served. The identity is the sha256 of the copied project files plus `bun.lock`
and `SITE_URL`, `ADSENSE_ENABLED`, `ADSENSE_PUBLISHER_ID` and
`GOOGLE_SITE_VERIFICATION`. When the active release already has the current
identity, the rebuild returns that release id and changes nothing. The core
manifest schema is unchanged.

The `rebuild` Job in `deploy/k3s/rebuild.yaml` is an Argo CD PostSync hook.
Argo CD runs it after every sync of the `blog` application, including image
pins and `blog-env` ConfigMap changes. A failure, such as the lease being
busy or a broken build, leaves `/data/current` on the previous release.

## Container and HTTP contract

One image, working directory `/app`, UID/GID **1000:1000**, TCP **8080**.
Runtime commands are `["bun","run","start"]` for web and
`["bun","run","job:daily"]`, `job:reports`, `job:backup`, or `recover` for
Kubernetes Jobs/CronJobs. The image contains `/app/src`, `/app/automation`,
`/app/config`, `/app/prompts`, `/app/db`, package/config/lock files,
`/app/node_modules` and the initial `/app/dist`. Build initial pages with
`BLOG_ARTICLES_FILE` unset; no model credential is needed.

The automation-owned server uses `Bun.serve`, supports GET/HEAD, correct MIME
types, path confinement and a real 404 response. `/healthz` returns 200 for
live process health. `/readyz` returns 200 only when an actual readable
`index.html` exists in the selected public root, otherwise 503.
No model or Google credential is required for either endpoint or serving.

For each request resolve `currentRelease(BLOG_DATA_DIR)` once, then open the
requested file beneath that returned immutable `directory`. The helper
returns `{id, directory}` or null when the pointer has never existed; an
invalid/dangling pointer throws. Null permits `/app/dist` as initial root.
Never serve `/data` itself, the release's parent, `articles.json`, snapshots,
drafts, SQLite, backup files or symlinks. Do not use a long-lived static
directory route that permanently captures the first current release.

HTML/RSS/sitemap should revalidate instead of caching stale documents.
The site should use self-contained or inline critical styling so a pointer
change cannot strand HTML on an old asset reference; any external hashed
assets must retain a working URL across release switches (the site and
server lanes must verify this together).

Data paths:

```text
/data/state.sqlite                 # WAL database; -wal/-shm are live files
/data/sources/<source-id>.json      # immutable snapshots
/data/drafts/<revision-hash>.json   # immutable drafts, indexed by SQLite
/data/approved/<revision-hash>.json # immutable approved article revisions
/data/work/<release-id>/            # articles.json and pending public output
/data/work/<release-id>.project/    # isolated temporary build checkout
/data/releases/<release-id>/        # articles.json, manifest.json, public/
/data/current -> releases/<id>      # atomic relative symlink
/data/backups/<backup-id>/          # complete backups
/data/backups/<backup-id>.pending/  # incomplete backup, never restore
```

Web may mount `/data` read-only. Workers require write access and `/tmp`;
`/app` can remain read-only when using the isolated build contract.
Use local-path explicitly, one web replica, and schedule all consumers of
the volume onto its selected node. Runtime jobs must not rebuild/publish
container images or commit generated articles to Git.

## Backup and restore

`store.backup(lease)` holds the writer transaction while serializing SQLite
and copying immutable sources/drafts/approved/releases plus the current
pointer into a staging directory. SQLite serialization includes WAL pages.
Its serialized header is normalized to rollback format before in-memory
deserialization, as required by SQLite's documented deserialize contract.
The standalone snapshot has no live writer lease; restore can acquire it.
All backup files/directories are fsynced before `.pending` is renamed to its
final UUID. `backup.json` identifies schema version, timestamp and release.
Work directories are intentionally excluded; restored interrupted builds
are abandoned and rebuilt.

For restore, stop all application writers, copy one completed backup's
contents to an empty local-path data root with UID/GID 1000, and run
`bun run recover` before resuming scheduled jobs. Do not overlay live WAL
files. Retain the source backup unchanged. An optional NFS backup job copies
only completed UUID directories, not the live database or `.pending`.
Backup copies currently retain all releases; capacity/retention needs an
operator policy before prolonged unattended operation.

## Verification ownership

Core tests exercise real SQLite connections and temporary files, including
fencing, immutable provenance, failed/repeated transitions, a SQLite trigger
that aborts the post-rename state update, reopened recovery, and restoring a
usable standalone backup. They do not claim to test production Astro pages,
HTTP routing, model generation, Google consent, a container, or Kubernetes.

`content.ts` and `releases.ts` are in the 200-250 pure-line warning band.
Before adding another responsibility, split source/report persistence or
release artifact verification into its own module; do not grow past 250.

Official references used for the selected contracts:

- `https://registry.npmjs.org/astro/7.4.12` and equivalent exact package endpoints.
- `https://bun.com/docs/runtime/sqlite`
- `https://www.sqlite.org/c3ref/deserialize.html`
- `https://docs.astro.build/en/reference/configuration-reference/`
- `https://oxc.rs/docs/guide/usage/linter/js-plugins.html`
- Official `docker.io/oven/bun:1.4.4` manifest, inspected with skopeo.
