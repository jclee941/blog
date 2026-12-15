# PROJECT KNOWLEDGE BASE

## OVERVIEW

blog.jclee.me ("오늘의 온도"): WordPress (GeneratePress + Site Kit) on k3s, plus a Bun worker
that writes grounded Korean articles through an OpenAI-compatible LLM, generates a featured image
and 1-2 in-body illustrations, and publishes through the WP REST API. Deps: zod, ky only. Deep
reference: `docs/architecture.md`; cluster ops: `ops/README.md`.

## Code Review Rules

- For publishing changes, trace a retry after WordPress creates a post but before the worker
  records its ID. A retry must recover the same post by slug and verify its owner. Flag paths
  that could publish a duplicate or overwrite another author's post.
- For article generation and refresh, trace a citation from the public post back to its fetched
  source. Source IDs and URLs come from stored snapshots, and each evidence quote must occur in
  its own source. Flag changes that let model output bypass either check.
- For pull request automation, trace which revision supplies executable code and which
  credentials the job receives. Flag paths that could execute contributor-controlled code on
  the deployment runner or with repository write credentials.

## STRUCTURE

```text
blog/
├── src/core/         # storage kernel: leased SQLite + immutable JSON files (own AGENTS.md)
├── automation/       # worker CLI: topics, sources, LLM, images, validation, WordPress (own AGENTS.md)
├── prompts/          # LLM prompts (article, trend-article, trend-safety, article-image)
├── config/           # sources.json allow-list, feeds.json (26 feeds across 19 outlets)
├── db/               # SQLite schema v1
├── deploy/k3s/       # blog Kustomize root + wordpress/ assets (own AGENTS.md)
├── ops/              # namespace + Argo CD app (operator-applied), validate.sh
├── infra/cloudflare/ # Terraform: tunnel + DNS; state in namespace blog
├── .cicd/            # CI gate, image identity/pin, runner, merge train (own AGENTS.md); workflows in .github/
├── docs/             # architecture.md, editorial-discovery.md, licenses/
├── tests/            # six suites (core, automation, ci, infra, domain, wordpress; own AGENTS.md)
└── oxlint-plugin.ts  # local lint rules
```

## WHERE TO LOOK

| Task                         | Location                                                                               | Notes                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change worker behavior       | `automation/worker.ts`                                                                 | see `automation/AGENTS.md`                                                                                                                                        |
| Model output repair          | `automation/model.ts` (`generateLongEnough`)                                           | sources restored from template; quotes filtered (see NOTES)                                                                                                       |
| Run records, day summary     | `automation/runlog.ts`, `alerts.ts`                                                    | `/data/runs.jsonl`; `worker runs [day]`; digest sends the summary to Slack                                                                                        |
| Article images               | `automation/images.ts`, `prompts/article-image.md`                                     | `IMAGE_MODEL` (`deploy/k3s/worker.env`), WebP, featured + 1-2 in-body figures; failures non-fatal                                                                 |
| Change article/source schema | `src/core/schema.ts`                                                                   | strict Zod; see `src/core/AGENTS.md`                                                                                                                              |
| Change LLM writing style     | `prompts/*.md`                                                                         | not pinned by tests; `promptVersion` hashes prompt files (`promptsHash`)                                                                                          |
| Worker env vars              | `automation/config.ts` + `deploy/k3s/worker.env` (`blog-env`) + `deploy/k3s/jobs.yaml` | checked by `tests/infra/config-contract.test.ts`                                                                                                                  |
| CronJob schedule / pod spec  | `deploy/k3s/jobs.yaml`                                                                 | see `## SCHEDULED JOBS` below (single literal table checked by `docs.test.ts`)                                                                                    |
| Public data blocks           | `automation/opendata.ts`, `deploy/k3s/wordpress/blog-opendata.php`                     | `opendata` CronJob stores `[blog_data name="..."]` HTML blocks in WordPress (`BLOG_DATA_BLOCKS`)                                                                  |
| Feed database                | `automation/feeds.ts`, `config/feeds.json`                                             | `feeds` CronJob fills `/data/feeds.sqlite`; `feedClusters` groups stories for `chooseTopics`                                                                      |
| WordPress look and pages     | `deploy/k3s/wordpress/blog-magazine.php`, `blog-magazine.css`, `page-*.html`           | warm serif theme, share bar, reading time (`blog-wordpress-assets` serves CSS via `Alias`)                                                                        |
| WordPress SEO / hardening    | `deploy/k3s/wordpress/blog-hardening.php`                                              | OG/Twitter, Article JSON-LD, `410 Gone` for retired slugs & `/news-sitemap.xml`, IndexNow, queued GSC Sitemaps API (`BLOG_GSC_SITEMAP_*` in `blog-analytics.php`) |
| WordPress setup              | `deploy/k3s/wordpress/wp-setup.sh`                                                     | PostSync hook: pages, menus, categories from `BLOG_CATEGORIES`, publisher credential                                                                              |
| Topic choice / fallback      | `automation/candidates.ts`, `trends.ts`, `deep-research.ts`, `google-news.ts`          | per-candidate boundary (`automation/boundary.ts`), Deep Research enrichment (`deep-research.ts`), Google News fallback (`GOOGLE_NEWS_FALLBACK`)                   |
| CI, release, merge train     | `.cicd/`                                                                               | see `.cicd/AGENTS.md`                                                                                                                                             |
| DNS / tunnel                 | `infra/cloudflare/*.tf`, `tests/domain/*.tftest.hcl`                                   | Cloudflare Tunnel + edge cache ruleset                                                                                                                            |

## SCHEDULED JOBS

Authoritative schedules and job deadlines in `deploy/k3s/jobs.yaml` (Asia/Seoul):

| CronJob         | Schedule        | Deadline | Notes                                                              |
| --------------- | --------------- | -------- | ------------------------------------------------------------------ |
| `blog-daily`    | `10 7 * * *`    | `3000s`  | Daily Korean article (`automation/cli.ts daily`)                   |
| `blog-digest`   | `30 21 * * *`   | `2400s`  | Evening Slack run summary and digest post when eligible (`digest`) |
| `blog-feeds`    | `*/15 * * * *`  | `900s`   | Collect `config/feeds.json` into `/data/feeds.sqlite` (`feeds`)    |
| `blog-opendata` | `40 6,20 * * *` | `900s`   | Build data.go.kr `[blog_data]` blocks into WordPress (`opendata`)  |
| `blog-visitors` | `0 22 * * *`    | `600s`   | Site Kit GA4/GSC nightly Slack report (`/scripts/visitors.php`)    |

## CODE MAP

| Symbol               | Type  | Location                 | Role                                    |
| -------------------- | ----- | ------------------------ | --------------------------------------- |
| `run`                | fn    | automation/worker.ts     | single entry for all commands           |
| `WorkerError`        | class | automation/http.ts       | typed failure; its code is the job code |
| `BlogStore`          | class | src/core/store.ts        | lease + content + jobs facade           |
| `record`             | fn    | automation/runlog.ts     | log line + run record                   |
| `StorageError`       | class | src/core/errors.ts       | typed storage failure                   |
| `ArticleSchema`      | zod   | src/core/schema.ts       | article envelope contract               |
| `selectArticle`      | fn    | automation/candidates.ts | try topic candidates in turn            |
| `generateLongEnough` | fn    | automation/model.ts      | one LLM article, expanded and repaired  |

## CONVENTIONS

- Bun only: `bun:sqlite`, `bun test`, `bun check` (types), `bun fmt` (`.oxfmtrc.json`, width 100,
  double quotes; covers `*.md` too, so run it after editing docs). Runtime and dependency pins live
  solely in `package.json`, `Dockerfile`, `.github/workflows/ci.yml`, and `deploy/k3s/*.yaml`.
- Do not copy cron expressions, deadlines, model IDs, env defaults/deployed values, or Secret
  consumers into docs outside the checked single-source tables (`## SCHEDULED JOBS`,
  `automation/README.md`, `ops/README.md`).
- tsconfig: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`,
  `noPropertyAccessFromIndexSignature` -> `import type`, conditional spreads (`...(x ? { x } : {})`).
- Two type-check projects: `tsconfig.core.json` (core + tests/core) is checked on its own; keep
  core free of `automation/` imports.
- Exact version pins everywhere (`tests/ci/pins.test.ts` enforces Bun and Terraform relations).
- Validate at boundaries with Zod (`strictObject`, `.readonly()`); trusted code has no extra checks.
- `AGENTS.md` and `README.md` are excluded by `.dockerignore`, so documentation edits never change
  the worker image tag or trigger a release.

## ANTI-PATTERNS (THIS PROJECT)

- `any`, `!` non-null, floating promises, non-exhaustive switch: lint errors (`--deny-warnings`).
- A suppression without `-- <reason>`; a U+2014 em dash in `src/` or `automation/` string literals (local rules `blog/*`).
- Secrets in Git, argv or logs. All credentials are operator-created Secrets (`ops/README.md`).
- Hand-editing the `images:` entry in `deploy/k3s/kustomization.yaml`: only `release.sh` rewrites it.
- Committing articles or source snapshots: content lives on the `blog-data` volume only.
- Trusting model-echoed machine data (URLs, ids, quotes): restore or verify it in `generate()`.
- Generated images with people, logos or text/numbers; article text that mentions the pipeline.

## UNIQUE STYLES

- Image tag = `src-` + 16 hex of sha256 over files admitted by `.dockerignore` (`!` lines). A
  commit that touches no image input reuses the tag; existing tags are never overwritten.
- Images are private GHCR packages: `ghcr.io/jclee941/blog/app` (pushed by `release.yml` with its
  job token) and `ghcr.io/jclee941/blog/github-runner` (pushed by hand). Pods pull them with the
  operator Secret `blog-registry-auth` (`imagePullSecrets`).
- `main` is protected by the GitHub ruleset `main`: no direct push, force push or deletion; PR
  with required checks `check` + `image` (up to date), squash merge only, linear history. Only the
  `blog-release` deploy key (`secrets.RELEASE_DEPLOY_KEY`) bypasses it.
- Release = branch -> PR -> squash auto-merge -> `ci` green on main -> `release.yml` on the
  self-hosted runner -> build/push -> pin commit `[skip ci]` pushed with the deploy key over
  `ssh.github.com:443` (runner egress is 443 only). Several PRs merge one at a time through
  `merge-train.yml` (`.cicd/AGENTS.md`). Rollback = revert a pin commit via PR.
- Inspect live node CPU/memory headroom with `ssh youtube kubectl describe node jclee-prd` (`ops/README.md`).
- Namespace `blog` enforces Pod Security `privileged` for the runner's host Docker socket.
  `tests/infra/manifests.test.ts` checks the restricted baseline on every other workload.
- Worker job keys are idempotent: a succeeded key replays its result, never re-posts (`daily:YYYY-MM-DD`,
  KST calendar day under `PUBLISH_PERIOD=day`; UTC hour under `hour`).
- New pods race kube-router: connections fail until the pod IP joins the NetworkPolicy sets, so
  every Job that connects at start waits, bounded (worker init container).

## COMMANDS

```bash
bun run check && bun run check:types   # core types, automation + its tests, then everything
bun run lint && bun run format:check
bun run test           # all suites; needs kubectl (kustomize) + terraform
.cicd/check.sh         # exactly what CI runs
.cicd/build.sh identity   # print image tag, no Docker
ops/validate.sh [--server]
bun run job:daily | bun run worker publish|refresh <id> [key]
bun run worker runs [YYYY-MM-DD]   # that Korean day's run summary from /data/runs.jsonl (no lease)
bun run job:feeds             # collect config/feeds.json into feeds.sqlite (no lease, no model)
bun run job:opendata          # build the public data blocks, store them in WordPress (no lease, no model)
bun run job:digest [YYYY-MM-DD]   # the Korean day's digest post; skipped below MIN_DIGEST_ARTICLES
bun run automation/cli.ts daily - <operator-key> --force-new   # extra post this period
```

## NOTES

- Topic screening and indexing: Trends and own feed clusters (`FEED_TOPICS`) are screened
  together using the flags in `deploy/k3s/worker.env` (`TOPIC_REQUIRE_LASTING`,
  `GOOGLE_NEWS_FALLBACK`, `TOPIC_PRIORITY`, `TOPIC_EXCLUDE`). Taxonomy metadata, search indexing,
  and navigation visibility live in `BLOG_CATEGORIES` (`deploy/k3s/wordpress/blog-hardening.php`,
  synced by `wp-setup.sh` and cross-checked by `tests/infra/manifests.test.ts`).
  A feed marked `official` in `config/feeds.json` (보건복지부 press releases, and 정책브리핑 policy news
  of every ministry through its data.go.kr service) gives its clusters every other screening slot
  next to practical headlines and puts its link first among a cluster's links, so the post cites the
  primary source. With a single scheduled daily run below `MIN_DIGEST_ARTICLES`, `blog-digest`
  sends the Slack day summary without publishing a digest post.
- data.go.kr: one key per account (Secret `blog-opendata`, `DATA_GO_KR_SERVICE_KEY`), valid only for
  the APIs the account applied for on the portal; any other answers 401 (api.odcloud.kr) or 403
  (apis.data.go.kr). In use: 청약홈 분양정보, 경쟁률, 신청·당첨자 통계 and 주택금융공사 디딤돌,
  전세자금대출 금리 (`blog-opendata`: `/housing-subscription-schedule/`, `/housing-subscription-score/`,
  `/loan-calculator/`), 정책브리핑 정책뉴스 (`blog-feeds`). Applied for and unused (2026-11-30):
  재정경제부 보도자료 (a one-sentence body, malformed JSON), 보조금24, 아파트 매매 실거래가.
- Cluster access is `ssh youtube kubectl ...` (node `jclee-prd`). `daily`/`digest` failures alert the
  `blog-slack` channel once per outage and again on recovery (`automation/alerts.ts`); details:
  `kubectl -n blog get jobs`, the pod log's `Worker error:` line, and `worker runs` for the day.
- Categories live in `BLOG_CATEGORIES` (`deploy/k3s/wordpress/blog-hardening.php`) and `CategorySchema`
  (`src/core/schema.ts`); `trends` is kept as an unindexed legacy archive slug.
- LLM: `LLM_MODEL`, `LLM_FALLBACK_MODEL`, `LLM_BASE_URL`, and `LLM_TIMEOUT_MS` live in
  `deploy/k3s/worker.env` (ytauto-cpa CLIProxyAPI shared with the YouTube automation). Gateway redeploys
  rename model IDs without notice: a renamed ID answers `http-400` (`model_not_found`) and the
  ordered `LLM_FALLBACK_MODEL` chain writes instead; the `daily-model` alert lists `GET /v1/models`.
  All IDs gone -> every run fails. Model output repair in `generate()` fixes linkified URLs and
  pasted whole-article quotes; the reader-facing AI disclosure never names the model.
- Verify a model-facing change before merging: inject the changed files into a copy of `/app`
  (`cp -r /app /tmp/app`) in a one-off Job made from `cronjob/blog-daily` with an operator key.
  Start one-off Jobs after the scheduled `daily` has finished, or they wait on the writer lease.
  Name the Job `blog-verify-<topic>` and delete it once its log is read: every pod in the
  namespace is `blog-<component>`.
- Nothing is backed up (backup CronJob removed 2026-11-29, owner's choice): losing a volume loses
  its data. For `blog-data` (worker state, post-id mapping) slug adoption still prevents duplicates.
- NetworkPolicies are enforced by kube-router (new pods use `wait-network`); keep them as defense
  in depth rather than the only control.
- GA4 via Site Kit REST in-pod needs the admin user set before plugins load (pre-seeded
  `$wp_filter['plugins_loaded']` calling `wp_set_current_user(1)`).
