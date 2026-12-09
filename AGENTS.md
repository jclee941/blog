# PROJECT KNOWLEDGE BASE

**Generated:** 2026-11-29
**Commit:** d72743f
**Branch:** main

## OVERVIEW

blog.jclee.me ("오늘의 온도"): WordPress (GeneratePress + Site Kit) on k3s, plus a Bun 1.4.4
TypeScript worker that writes grounded Korean articles once a day via an LLM, with a
generated featured image and 1-2 in-body illustrations, and publishes through the WP REST API.
Deps: zod, ky only. Deep reference: `docs/architecture.md`; cluster ops: `ops/README.md`.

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

```
blog/
├── src/core/        # storage kernel: leased SQLite + immutable JSON files (own AGENTS.md)
├── automation/      # worker CLI: topics, sources, LLM, images, validation, WordPress (own AGENTS.md)
├── prompts/         # LLM prompts (article, trend-article, trend-safety, article-image)
├── config/          # sources.json allow-list, feeds.json (26 feeds: 17 Korean outlets + 2 official feeds)
├── db/              # SQLite schema v1
├── deploy/k3s/      # blog Kustomize root + wordpress/ assets (own AGENTS.md)
├── ops/             # namespace + Argo CD app (operator-applied), validate.sh
├── infra/cloudflare/# Terraform: tunnel + DNS; state in namespace blog
├── .cicd/           # CI gate, image identity/pin, runner, merge train (own AGENTS.md); workflows in .github/
├── docs/            # architecture.md, editorial-discovery.md, licenses/
├── tests/           # core, automation, ci, infra (manifest asserts), domain (terraform) (own AGENTS.md)
└── oxlint-plugin.ts # local lint rules
```

## WHERE TO LOOK

| Task                         | Location                                                                                       | Notes                                                                                                                                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change worker behavior       | `automation/worker.ts`                                                                         | see `automation/AGENTS.md`                                                                                                                                                                                                                                    |
| Model output repair          | `automation/model.ts` `generate()` (private; `generateLongEnough` is the export)               | sources restored from template; quotes filtered (see NOTES)                                                                                                                                                                                                   |
| Run records, day summary     | `automation/runlog.ts`, `alerts.ts`                                                            | `/data/runs.jsonl`; `worker runs [day]`; digest sends the summary to Slack                                                                                                                                                                                    |
| Article images               | `automation/images.ts`, `prompts/article-image.md`                                             | `IMAGE_MODEL` (`gemini-nano-banana-2.1`), WebP, featured + 1-2 in-body figures; failures non-fatal                                                                                                                                                            |
| Change article/source schema | `src/core/schema.ts`                                                                           | strict Zod; see `src/core/AGENTS.md`                                                                                                                                                                                                                          |
| Change LLM writing style     | `prompts/*.md`                                                                                 | not pinned by tests; bump `PROMPT_VERSIONS` in model.ts                                                                                                                                                                                                       |
| Worker env vars              | `automation/config.ts` + `deploy/k3s/kustomization.yaml` (`blog-env`) + `deploy/k3s/jobs.yaml` | keep all three in sync                                                                                                                                                                                                                                        |
| CronJob schedule / pod spec  | `deploy/k3s/jobs.yaml`                                                                         | `blog-daily` `10 7 * * *`, `blog-digest` `30 21 * * *`, `blog-visitors` `0 22 * * *` KST, `blog-feeds` `*/15 * * * *`, `blog-opendata` `40 6,20 * * *`                                                                                                        |
| Public data blocks           | `automation/opendata.ts`, `deploy/k3s/wordpress/blog-opendata.php`                             | `opendata` CronJob builds the 청약 schedule, winning scores and policy loan rates from data.go.kr and stores them in WordPress; a page shows a block with `[blog_data name="..."]`                                                                            |
| Feed database                | `automation/feeds.ts`, `config/feeds.json`                                                     | `feeds` CronJob fills `/data/feeds.sqlite` every 15 min; `feedClusters` groups it (2+ outlets) for `chooseTopics`                                                                                                                                             |
| WordPress look and pages     | `deploy/k3s/wordpress/blog-magazine.php/.css`, `page-*.html`                                   | warm serif theme, share bar, reading time                                                                                                                                                                                                                     |
| WordPress SEO / hardening    | `deploy/k3s/wordpress/blog-hardening.php`                                                      | OG/Twitter, Article/category JSON-LD, archive + front page canonical, `/news-sitemap.xml` (48 h), IndexNow (shared + Naver), queued GSC Sitemaps API (`blog-analytics.php`, 310 s delay / 600 s cooldown), Naver verification, ads.txt, sitemap scope/lastmod |
| WordPress setup              | `deploy/k3s/wordpress/wp-setup.sh`                                                             | PostSync hook: pages, menus, categories, name migration                                                                                                                                                                                                       |
| Topic choice / fallback      | `automation/candidates.ts`, `trends.ts`, `google-news.ts`                                      | per-candidate failure boundary; Google News when no trend qualifies                                                                                                                                                                                           |
| CI, release, merge train     | `.cicd/`                                                                                       | see `.cicd/AGENTS.md`                                                                                                                                                                                                                                         |
| Autonomous ops loop (T3)     | `.agents/skills/blog-auto-loop/SKILL.md`, `ops/auto-loop/`                                     | T3 Code self-evolving loop: snapshot -> hypothesis -> implement -> Claude/Antigravity review -> PR/deploy -> evaluate/rollback -> knowledge; 15m zero-LLM watch -> webhook                                                                                    |
| DNS / tunnel                 | `infra/cloudflare/*.tf`, `tests/domain/*.tftest.hcl`                                           |                                                                                                                                                                                                                                                               |

## CODE MAP

Refs: whole-word matches under `automation/`, `src/`, `tests/` (2026-11-29).

| Symbol               | Type  | Location                 | Refs | Role                                    |
| -------------------- | ----- | ------------------------ | ---- | --------------------------------------- |
| `run`                | fn    | automation/worker.ts     | 294  | single entry for all commands           |
| `WorkerError`        | class | automation/http.ts       | 102  | typed failure; its code is the job code |
| `BlogStore`          | class | src/core/store.ts        | 85   | lease + content + jobs facade           |
| `record`             | fn    | automation/runlog.ts     | 38   | log line + run record                   |
| `StorageError`       | class | src/core/errors.ts       | 36   | typed storage failure                   |
| `ArticleSchema`      | zod   | src/core/schema.ts       | 24   | article envelope contract               |
| `selectArticle`      | fn    | automation/candidates.ts | 7    | try topic candidates in turn            |
| `generateLongEnough` | fn    | automation/model.ts      | 5    | one LLM article, expanded and repaired  |

## CONVENTIONS

- Bun only: `bun:sqlite`, `bun test`, `bun check` (types), `bun fmt` (`.oxfmtrc.json`, width 100,
  double quotes; it covers `*.md` too, so run it after editing docs). No packages that duplicate
  Bun builtins (`Bun.Image` converts images).
- tsconfig: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`,
  `noPropertyAccessFromIndexSignature` -> `import type`, conditional spreads (`...(x ? { x } : {})`).
- Two type-check projects: `tsconfig.core.json` (core + tests/core) is checked on its own; keep
  core free of `automation/` imports.
- Exact version pins everywhere: package.json, Bun image tag+digest, Actions by commit SHA,
  WordPress/MariaDB by digest, CDN fonts by version. `engines.bun` must equal the image's Bun.
- Validate at boundaries with Zod (`strictObject`, `.readonly()`); trusted code has no extra checks.
- AGENTS.md files are committed; change them through a PR. `automation/` and `src/core/` copies
  are image inputs, so editing them changes the image tag and triggers a release.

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
- Node CPU requests are full (6000m/6000m): blog pods request 1-2m and a new pod fits only into requests another gives back.
- Namespace `blog` enforces Pod Security `privileged` for the runner's host Docker socket.
  `tests/infra/manifests.test.ts` checks the restricted baseline on every other workload.
- Worker job keys are idempotent: a succeeded key replays its result, never re-posts (`daily:YYYY-MM-DDTHH`, UTC).
- New pods race kube-router: connections fail until the pod IP joins the NetworkPolicy sets, so
  every Job that connects at start waits, bounded (worker init container).

## COMMANDS

```bash
bun run check && bun run check:types   # core types, automation + its tests, then everything
bun run lint && bun run format:check
bun run test           # all suites; needs kubectl (kustomize) + terraform 1.15.8
.cicd/check.sh         # exactly what CI runs
.cicd/build.sh identity   # print image tag, no Docker
ops/validate.sh [--server]
bun run job:daily | bun run worker publish|refresh <id> [key]
bun run worker runs [YYYY-MM-DD]   # that Korean day's run summary from /data/runs.jsonl (no lease)
bun run job:feeds             # collect config/feeds.json into feeds.sqlite (no lease, no model)
bun run job:opendata          # build the public data blocks, store them in WordPress (no lease, no model)
bun run job:digest [YYYY-MM-DD]   # the Korean day's digest post; <3 articles -> skipped
bun run automation/cli.ts daily - <operator-key> --force-new   # extra post this period
```

## NOTES

- Topic order: Trends and own feed clusters (`FEED_TOPICS=true`) are screened together; deployed
  `TOPIC_REQUIRE_LASTING=true` and `GOOGLE_NEWS_FALLBACK=false` keep only `lasting` topics
  (청약, 대출, 세금, 연금, 지원금, 생활요금), skipping quiet days (`no-eligible-trend`) instead
  of filling slots with general news. `TOPIC_PRIORITY=economy` ranks economy topics first;
  `TOPIC_EXCLUDE=entertainment,sports,tech,life` drops off-topic categories (AdSense pivot,
  2026-12-09), and their legacy posts and archives stay noindex and out of navigation/search/sitemaps
  (`BLOG_UNINDEXED_CATEGORIES` in `blog-hardening.php`).
  A feed marked `official` in `config/feeds.json` (보건복지부 press releases, and 정책브리핑 policy news
  of every ministry through its data.go.kr service) gives its clusters every other screening slot
  next to practical headlines and puts its link first among a cluster's links, so the post cites the
  primary source. One post a day (07:10 KST) is below the three
  a digest needs: `blog-digest` still runs for the Slack day summary but publishes nothing.
- data.go.kr: one key per account (Secret `blog-opendata`, `DATA_GO_KR_SERVICE_KEY`), valid only for
  the APIs the account applied for on the portal; any other answers 401 (api.odcloud.kr) or 403
  (apis.data.go.kr). In use: 청약홈 분양정보, 경쟁률, 신청·당첨자 통계 and 주택금융공사 디딤돌,
  전세자금대출 금리 (`blog-opendata`: `/housing-subscription-schedule/`, `/housing-subscription-score/`,
  `/loan-calculator/`), 정책브리핑 정책뉴스 (`blog-feeds`). Applied for and unused (2026-11-30):
  재정경제부 보도자료 (a one-sentence body, malformed JSON), 보조금24, 아파트 매매 실거래가.
- Cluster access is `ssh youtube kubectl ...` (node `jclee-prd`). `daily`/`digest` failures alert the
  `blog-slack` channel once per outage and again on recovery (`automation/alerts.ts`); details:
  `kubectl -n blog get jobs`, the pod log's `Worker error:` line, and `worker runs` for the day.
- Categories: entertainment, sports, economy, society, tech, life (`trends` kept for old URLs).
- LLM: `LLM_MODEL=gemini-4-neon` via ytauto-cpa `http://192.168.50.220:8317/v1` (Service externalIP,
  CLIProxyAPI gemini-web, shared with the YouTube automation), 240 s per request. Its redeploys
  rename ids without notice (2026-11-23, 2026-11-26): a renamed id answers `http-400`
  (`model_not_found`) and the ordered `LLM_FALLBACK_MODEL` chain writes instead; the `daily-model`
  alert lists the ids served now (`GET /v1/models`). All ids gone -> every run fails. The chain
  ends with the three `gemini-ais-4-*` ids: the AI Studio route with its own quota (2026-11-30).
  Gemini web models rewrite URLs as `[url](url)` and paste whole articles as quotes (`generate()`
  repairs both). The reader-facing AI disclosure never names the model.
- Verify a model-facing change before merging: inject the changed files into a copy of `/app`
  (`cp -r /app /tmp/app`) in a one-off Job made from `cronjob/blog-daily` with an operator key.
  Start one-off Jobs after the hourly `daily` has finished, or they wait on the writer lease.
  Name the Job `blog-verify-<topic>` and delete it once its log is read: every pod in the
  namespace is `blog-<component>` (earlier one-offs were `verify-...`, `daily-retry-...`).
- Nothing is backed up (backup CronJob removed 2026-11-29, owner's choice): losing a volume loses
  its data. For `blog-data` (worker state, post-id mapping) slug adoption still prevents duplicates.
- NetworkPolicy enforcement on the cluster is unproven; don't rely on it as the only control.
- GA4 via Site Kit REST in-pod needs the admin user set before plugins load (pre-seeded
  `$wp_filter['plugins_loaded']` calling `wp_set_current_user(1)`).
