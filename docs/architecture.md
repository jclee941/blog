# Automated Blog Architecture (Cloudflare)

`blog.jclee.me` ("오늘의 온도") runs entirely on Cloudflare without k3s, WordPress, or MariaDB:

- **Cloudflare Workers** (`blog`, `cloudflare/src/index.ts`): serves SSR HTML, RSS, sitemaps,
  `ads.txt`, `robots.txt`, IndexNow key files, `/contact/` inquiry handler, R2 media, and the
  Bearer-protected `/admin/*` API.
- **Custom Domains**: `blog.jclee.me` (primary site) and `jclee.me` (serves `/ads.txt` and IndexNow
  keys directly; `301`-redirects all other paths to `https://blog.jclee.me`).
- **D1 (`blog-db`)**: stores posts (published articles, static pages, retired 410 slugs), tags,
  `post_tags`, media metadata, inquiries, `opendata_blocks`, `kv_options`, `sources`, `drafts`,
  `articles`, `jobs`, `feed_items`, `feed_health`, `opendata_block_state`, `opendata_pending_alert`,
  and `runs` (schema in `cloudflare/migrations/0001_initial.sql`).
- **R2 (`blog-media`)**: stores uploaded/generated WebP images (`wp-content/uploads/...`), immutable
  content-addressed worker snapshots (`data/sources/`, `data/drafts/`, `data/approved/`), and static
  assets (`assets/blog-magazine.css`, `assets/pages/*.html`, `assets/prompts/*.md`).
- **Images binding (`IMAGES`)**: converts generated article imagery to WebP at the edge.
- **Durable Object (`WriterLockDO`)**: SQLite-backed exclusive single-writer lease with TTL and
  heartbeat fencing so concurrent runs cannot duplicate or corrupt posts.
- **Workflows**:
  - `DailyArticleWorkflow` (`blog-daily`): multi-step durable topic selection, Deep Research SSE
    enrichment (via `gateway.jclee.me` LiteLLM gateway + `gateway-front` SSE keep-alive), source
    snapshotting, grounded article
    generation/repair/validation, image generation, D1 publish, and IndexNow/Slack notification.
  - `VisitorsReportWorkflow` (`blog-visitors`): GA4/GSC inspection and nightly Slack report via
    WebCrypto RS256 Service Account auth (returns `credentials-missing` until Google credentials are
    configured).
- **Cron Triggers** (UTC, configured in `cloudflare/wrangler.jsonc`): feeds (`*/15 * * * *`),
  opendata (`40 21,11 * * *`), daily article (`10 22 * * *`), digest (`30 12 * * *`), and visitors
  report (`0 13 * * *`).

## Runtime & Secrets

- Non-secret configuration lives in `cloudflare/wrangler.jsonc` (`vars`).
- Secrets live strictly in Cloudflare Worker Secrets (never committed to Git):
  - `LLM_API_KEY`: OpenAI-compatible LiteLLM gateway (`gateway.jclee.me`) virtual key.
  - `DATA_GO_KR_SERVICE_KEY`: Public data portal (`apis.data.go.kr`, `api.odcloud.kr`) key.
  - `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` (optional `SLACK_THREAD_TS`): alerts, digest, contact
    notifications, and visitor reports.
  - `ADMIN_TOKEN`: Bearer token for `/admin/*` (constant-time SHA-256 verification, fail closed).
  - `T3_DEFECT_WEBHOOK_URL`, `T3_DEFECT_WEBHOOK_HMAC_SECRET` (optional): signed HMAC-SHA256
    defect notifications to T3 Code (Safe-OFF by default via `T3_DEFECT_WEBHOOK_ENABLED="false"`
    and D1 `kv_options` `t3_defect_webhook_policy_v1`; see `docs/aiops-webhooks.md`).
  - `GOOGLE_SERVICE_ACCOUNT_JSON` (optional, or `GOOGLE_OAUTH_REFRESH_TOKEN` + client id/secret):
    enables `VisitorsReportWorkflow`.
- `INDEXNOW_KEY` is resolved from `env.INDEXNOW_KEY` or D1 `kv_options` (`key = 'indexnow_key'`).

## Verification & Operations

- **Local & CI gates** (`.github/workflows/ci.yml` on `ubuntu-latest`, Bun `1.4.4`):
  `check` (TypeScript), `lint` (type-aware `oxlint --deny-warnings`), `format:check` (`bun fmt`),
  `test` (randomized Bun unit/integration tests against SQLite-backed D1/R2/DO fakes), `build`
  (bundle to `cloudflare/dist/worker.js`), and `deploy:dry-run` (`wrangler deploy --dry-run`).
- **Admin endpoints** (require `Authorization: Bearer $ADMIN_TOKEN`):
  - `GET /admin/health`: D1 row counts, credential presence booleans (no secret values),
    non-secret `t3DefectWebhook` readiness summary, and `llm` endpoint/model summary.
  - `GET/PATCH /admin/defect-webhook`, `POST /admin/defect-webhook/test`: inspect/update runtime
    T3 defect webhook policy and run signed dry-run or live delivery probes.
  - `GET /admin/inquiries`: list recent `/contact/` inquiries.
  - `POST /admin/trigger/{feeds,opendata,daily,digest,visitors,probe-llm,probe-deep-research}`:
    manual run or live LLM catalog / Deep Research SSE keep-alive probe.
  - `POST /admin/cache/purge`: purge edge cache entries.
- **Public parity check**: `cloudflare/scripts/verify-parity.ts` checks homepage, stylesheet,
  `ads.txt`, IndexNow key, `robots.txt`, `wp-sitemap.xml`, RSS feed, `410` gone endpoints, `403`
  security denials, all 7 static pages, every sitemap post, sampled R2 images, optional retired
  slugs, and optional apex `jclee.me` redirects.

## History

Migrated cold from k3s (`blog` namespace: WordPress + MariaDB + Bun CronJobs + `blog-cloudflared` +
`blog-runner`) on 2026-12-24 with 100% database and media parity (`52` posts, `7` pages, `230`
retired 410 slugs, `989` media rows, `5,251` R2 files, `1,747` `/data` snapshots).
