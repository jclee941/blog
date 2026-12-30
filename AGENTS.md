# PROJECT KNOWLEDGE BASE

## OVERVIEW

blog.jclee.me ("오늘의 온도"): 100% Cloudflare-hosted Korean practical-economy blog built on
Cloudflare Workers (SSR), D1 (`blog-db`), R2 (`blog-media`), Images, Durable Objects
(`WriterLockDO`), and Workflows (`DailyArticleWorkflow`, `VisitorsReportWorkflow`). Apex `jclee.me`
serves `/ads.txt` and IndexNow verification files directly and `301`-redirects everything else to
`https://blog.jclee.me`. Deep reference: `docs/architecture.md`.

## STRUCTURE

```text
blog/
├── cloudflare/
│   ├── src/
│   │   ├── index.ts          # fetch + scheduled entrypoint & DO/Workflow exports
│   │   ├── types.ts          # Env bindings & row/asset interfaces
│   │   ├── web/              # SSR routes, layout, articles, calculators, intent, SEO
│   │   └── automation/       # feeds, opendata, LLM, deep-research, images, workflows, admin API
│   ├── migrations/           # D1 SQLite migrations (0001_initial.sql)
│   ├── assets/               # blog-magazine.css & static page-*.html originals
│   ├── scripts/              # verify-parity.ts live verification & worktree-gc.ts cleanup CLIs
│   ├── tests/                # web.test.ts, automation.test.ts, t3-defect-webhook.test.ts, worktree-gc.test.ts
│   └── wrangler.jsonc        # Worker routes, bindings, crons, non-secret vars
├── prompts/                  # LLM prompt templates (synced to R2 assets/prompts/)
├── config/                   # sources.json allow-list, feeds.json reference list
├── docs/                     # architecture.md, aiops-webhooks.md, editorial-discovery.md, licenses/
└── .github/workflows/ci.yml  # ubuntu-latest CI gate (check)
```

## SCHEDULED JOBS

Authoritative UTC cron expressions in `cloudflare/wrangler.jsonc` (`src/index.ts` `scheduled()`):

| UTC Cron         | KST Equivalent | Handler                  | Notes                                                        |
| ---------------- | -------------- | ------------------------ | ------------------------------------------------------------ |
| `*/15 * * * *`   | Every 15 min   | `collectFeeds`           | Collect 26 feeds (official + media) into D1 `feed_items`     |
| `40 21,11 * * *` | 06:40, 20:40   | `publishOpenData`        | Build data.go.kr `[blog_data]` blocks into D1                |
| `10 22 * * *`    | 07:10          | `DailyArticleWorkflow`   | Daily grounded Korean article (DO lock + D1/R2 + Images)     |
| `30 12 * * *`    | 21:30          | `publishDigest`          | Evening Slack summary and digest post when eligible          |
| `0 13 * * *`     | 22:00          | `VisitorsReportWorkflow` | GA4/GSC nightly Slack report (requires Google SA credential) |

## CODE MAP

| Symbol                   | Role                                                        | Location                                         |
| ------------------------ | ----------------------------------------------------------- | ------------------------------------------------ |
| `default`                | Worker `fetch` & `scheduled` entrypoint                     | `cloudflare/src/index.ts`                        |
| `handlePublicRequest`    | SSR router, apex redirect, R2 media, SEO/feeds/contact      | `cloudflare/src/web/routes.ts`                   |
| `handleAdminRequest`     | Bearer-authenticated `/admin/*` triggers, health, cache     | `cloudflare/src/automation/admin.ts`             |
| `WriterLockDO`           | Single-writer SQLite Durable Object lease lock              | `cloudflare/src/automation/storage.ts`           |
| `DailyArticleWorkflow`   | Multi-step durable article generation & publishing workflow | `cloudflare/src/automation/daily-workflow.ts`    |
| `VisitorsReportWorkflow` | GA4/GSC nightly inspection & Slack report workflow          | `cloudflare/src/automation/visitors-workflow.ts` |
| `publishOpenData`        | 청약홈/주택금융공사 data.go.kr fetcher & block renderer     | `cloudflare/src/automation/opendata.ts`          |
| `collectFeeds`           | Feed collector & multi-outlet cluster builder               | `cloudflare/src/automation/feeds.ts`             |
| `emitDefectWebhook`      | Signed HMAC-SHA256 T3 Code defect emitter & D1 cooldown     | `cloudflare/src/automation/t3-defect-webhook.ts` |
| `runWorktreeGc`          | Safe merged/settled Git worktree & branch garbage collector | `cloudflare/scripts/worktree-gc.ts`              |

## CONVENTIONS & SAFETY

- **Bun 1.4.4** (`engines.bun`, `.github/workflows/ci.yml`): strict TypeScript (`noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `noPropertyAccessFromIndexSignature`),
  type-aware `oxlint --deny-warnings`, `bun fmt` (`.oxfmtrc.json`, width 100, double quotes).
- **No Node/Bun runtime APIs in `cloudflare/src/**`**: Workers runtime only (`nodejs_compat` enabled
  solely for library compatibility).
- **Secrets via Wrangler only** (`wrangler secret put` / `bulk`, never committed or logged):
  `LLM_API_KEY`, `DATA_GO_KR_SERVICE_KEY`, `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID`, `ADMIN_TOKEN`,
  optional `SLACK_THREAD_TS`, optional `T3_DEFECT_WEBHOOK_URL` / `T3_DEFECT_WEBHOOK_HMAC_SECRET`,
  and optional `GOOGLE_SERVICE_ACCOUNT_JSON` (or OAuth refresh trio) for `VisitorsReportWorkflow`.
  `INDEXNOW_KEY` is read from `env.INDEXNOW_KEY` or D1 `kv_options` (`key = 'indexnow_key'`).
- **Apex DNS**: `jclee.me` carries mail `MX` and verification `TXT` records that must never be
  removed when managing Worker Custom Domains.
- **No band-aids / strict provenance**: source IDs, URLs, and quotes come from stored immutable R2
  snapshots and are verified verbatim before publishing. Posts are never duplicated on retry thanks
  to `WriterLockDO` lease + D1 slug/owner checks.
- **No em dash (`U+2014`)** in reader-facing `cloudflare/src/web` files.

## COMMANDS

```bash
bun install --frozen-lockfile && bun install --cwd cloudflare --frozen-lockfile
bun run check             # tsc --noEmit on cloudflare/tsconfig.json
bun run lint              # oxlint --type-aware --deny-warnings
bun run format:check      # bun fmt --no-script --check
bun run test              # cloudflare/tests (randomized order)
bun run build             # bundle Worker to cloudflare/dist/worker.js
bun run deploy:dry-run    # wrangler deploy --dry-run --env=""
bun run worktree:gc       # safe --dry-run inspection of merged/settled worktrees

# Production deploy (requires CLOUDFLARE_API_KEY/EMAIL or scoped Workers/D1/R2 token)
cd cloudflare && bunx wrangler deploy --env=""

# Live parity check
INDEXNOW_KEY=<key> bun run cloudflare/scripts/verify-parity.ts https://blog.jclee.me --check-apex
```

## CI & BRANCH PROTECTION

- `main` is protected by GitHub ruleset `main` (`27436510`): PR required, squash merge only, linear
  history, required check `check` (GitHub Actions on `ubuntu-latest`).
- Documentation edits should be formatted with `bun fmt`.
