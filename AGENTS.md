# PROJECT KNOWLEDGE BASE

**Generated:** 2026-11-23
**Commit:** 155a6ef
**Branch:** main

## OVERVIEW

blog.jclee.me ("오늘의 온도"): WordPress (GeneratePress + Site Kit) on k3s, plus a Bun 1.4.4
TypeScript worker that writes one grounded Korean article every hour via an LLM, with a generated
featured image and 1-3 in-body illustrations, and publishes it through the WP REST API.
Deps: zod, ky only. Deep reference: `docs/architecture.md`; cluster ops: `ops/README.md`.

## STRUCTURE

```
blog/
├── src/core/        # storage kernel: leased SQLite + immutable JSON files (own AGENTS.md)
├── automation/      # worker CLI: topics, sources, LLM, images, validation, WordPress (own AGENTS.md)
├── prompts/         # LLM prompts (article, trend-article, trend-safety, article-image)
├── config/          # sources.json allow-list, feeds.json (51 feeds from 25 Korean outlets)
├── db/              # SQLite schema v1
├── deploy/k3s/      # blog Kustomize root + wordpress/ assets (own AGENTS.md)
├── ops/             # namespace + Argo CD app (operator-applied), validate.sh
├── infra/cloudflare/# Terraform: tunnel + DNS; state in namespace blog
├── .cicd/           # CI gate, image identity/pin, runner, merge train (own AGENTS.md)
├── docs/            # architecture.md, editorial-discovery.md, licenses/
├── tests/           # core, automation, ci, infra (manifest asserts), domain (terraform)
└── oxlint-plugin.ts # local lint rules
```

## WHERE TO LOOK

| Task                         | Location                                                                                       | Notes                                                                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change worker behavior       | `automation/worker.ts`                                                                         | see `automation/AGENTS.md`                                                                                                                                                   |
| Model output repair          | `automation/model.ts` `generate()`                                                             | sources restored from template; quotes filtered (see NOTES)                                                                                                                  |
| Article images               | `automation/images.ts`, `prompts/article-image.md`                                             | gpt-image-2.6, WebP, featured + 1-3 in-body figures (one per later section); failures non-fatal                                                                              |
| Change article/source schema | `src/core/schema.ts`                                                                           | strict Zod; see `src/core/AGENTS.md`                                                                                                                                         |
| Change LLM writing style     | `prompts/*.md`                                                                                 | not pinned by tests; bump `PROMPT_VERSIONS` in model.ts                                                                                                                      |
| Worker env vars              | `automation/config.ts` + `deploy/k3s/kustomization.yaml` (`blog-env`) + `deploy/k3s/jobs.yaml` | keep all three in sync                                                                                                                                                       |
| CronJob schedule / pod spec  | `deploy/k3s/jobs.yaml`                                                                         | `blog-daily` `10 * * * *`, `blog-digest` `30 21 * * *`, `blog-visitors` `0 22 * * *`, `blog-backup` `0 4 * * *` KST, `blog-feeds` `*/15 * * * *`                             |
| Feed database                | `automation/feeds.ts`, `config/feeds.json`                                                     | `feeds` CronJob fills `/data/feeds.sqlite` every 15 min; `selectArticle` clusters it (2+ outlets)                                                                            |
| Evening digest post          | `automation/digest.ts`                                                                         | key `digest:YYYY-MM-DD` (KST), category `digest`, no model call                                                                                                              |
| WordPress look and pages     | `deploy/k3s/wordpress/blog-magazine.php/.css`, `page-*.html`                                   | warm serif theme, share bar, reading time                                                                                                                                    |
| WordPress SEO / hardening    | `deploy/k3s/wordpress/blog-hardening.php`                                                      | OG, NewsArticle/category JSON-LD, archive + front page canonical, `/news-sitemap.xml` (48 h), IndexNow (shared + Naver endpoint), Naver verification, ads.txt, sitemap scope |
| WordPress setup              | `deploy/k3s/wordpress/wp-setup.sh`                                                             | PostSync hook: pages, menus, categories, name migration                                                                                                                      |
| Topic choice / fallback      | `automation/candidates.ts`, `trends.ts`, `google-news.ts`                                      | per-candidate failure boundary; Google News when no trend qualifies                                                                                                          |
| CI, release, merge train     | `.cicd/`                                                                                       | see `.cicd/AGENTS.md`                                                                                                                                                        |
| DNS / tunnel                 | `infra/cloudflare/*.tf`, `tests/domain/*.tftest.hcl`                                           |                                                                                                                                                                              |

## CODE MAP

| Symbol          | Type  | Location                 | Role                            |
| --------------- | ----- | ------------------------ | ------------------------------- |
| `run`           | fn    | automation/worker.ts     | single entry for all commands   |
| `generate`      | fn    | automation/model.ts      | one LLM article + output repair |
| `articleImages` | fn    | automation/images.ts     | generate/upload illustrations   |
| `selectArticle` | fn    | automation/candidates.ts | try trend candidates in turn    |
| `BlogStore`     | class | src/core/store.ts        | lease + content + jobs facade   |
| `StorageError`  | class | src/core/errors.ts       | typed storage failure           |
| `ArticleSchema` | zod   | src/core/schema.ts       | article envelope contract       |
| `settings`      | fn    | automation/config.ts     | env boundary parse              |

## CONVENTIONS

- Bun only: `bun:sqlite`, `bun test`, `bun check` (types), `bun fmt` (`.oxfmtrc.json`, width 100,
  double quotes). Do not add packages that duplicate Bun builtins (`Bun.Image` converts images).
- tsconfig: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax` -> use `import type`, conditional
  spreads (`...(x ? { x } : {})`) instead of `undefined` props.
- Two type-check projects: `tsconfig.core.json` (core + tests/core) is checked on its own; keep
  core free of `automation/` imports.
- Markdown is formatted too: `bun fmt` covers `*.md`, so run it after editing docs.
- Exact version pins everywhere: package.json, Bun image tag+digest, Actions by commit SHA,
  WordPress/MariaDB by digest, CDN fonts by version. `engines.bun` must equal the image's Bun.
- Validate at boundaries with Zod (`strictObject`, `.readonly()`); trusted code has no extra checks.
- AGENTS.md files are committed; change them through a PR. `automation/` and `src/core/` copies
  are image inputs, so editing them changes the image tag and triggers a release.

## ANTI-PATTERNS (THIS PROJECT)

- `any`, `!` non-null, floating promises, non-exhaustive switch: lint errors (`--deny-warnings`).
- Any `oxlint-disable` / `@ts-expect-error` without `-- <reason>` (rule `blog/require-suppression-reason`).
- U+2014 em dash in string literals under `src/` or `automation/` (rule `blog/no-em-dash-copy`).
- Secrets in Git, argv or logs. All credentials are operator-created Secrets (`ops/README.md`).
- Hand-editing the `images:` entry in `deploy/k3s/kustomization.yaml`: only `release.sh` rewrites it.
- Committing articles or source snapshots: content lives on the `blog-data` volume only.
- Trusting model-echoed machine data (URLs, ids, quotes): restore or verify it in `generate()`.
- Generated images with people, logos or text/numbers; article text that mentions the pipeline.

## UNIQUE STYLES

- Image tag = `src-` + 16 hex of sha256 over files admitted by `.dockerignore` (`!` lines). A
  commit that touches no image input reuses the tag; existing tags are never overwritten.
- `main` is protected by the GitHub ruleset `main`: no direct push, force push or deletion; PR
  with required checks `check` + `image` (up to date), squash merge only, linear history. Only the
  `blog-release` deploy key (`secrets.RELEASE_DEPLOY_KEY`) bypasses it.
- Release = branch -> `gh pr create` -> `gh pr merge --squash --auto` -> `ci` green -> squash
  merge -> `ci` success on main -> `release.yml` on self-hosted runner -> build/push -> pin commit
  `[skip ci]` pushed with the deploy key over `ssh.github.com:443` (runner egress is 443 only).
  Several PRs merge one at a time: `merge-train.yml` takes auto-merge PRs in enable order, waits
  for main's release, updates the head's branch and approves its `ci` run; conflicts/failures leave the queue.
  Rollback = revert a pin commit via PR. `Release ...: pin app image` commits are bots.
- Node CPU requests are full (6000m/6000m): runtime Deployments and MariaDB request 1m; the runner
  requests 2m. A new pod only fits into requests another pod gives back. Limits are real.
- Namespace `blog` enforces Pod Security `privileged` for the runner's host Docker socket.
  `tests/infra/manifests.test.ts` checks the restricted baseline on every other workload.
- Worker job keys are idempotent: a succeeded key replays its result, never re-posts. Hourly keys
  are `daily:YYYY-MM-DDTHH` (UTC); no eligible trend ends `skipped` / `no-eligible-trend`.
- New pods race kube-router: connections fail until the pod IP joins the NetworkPolicy sets, so
  every Job that connects at start waits, bounded (worker init container, backup.sh ping loop).

## COMMANDS

```bash
bun install --frozen-lockfile
bun run check          # core types, then automation + its tests
bun run check:types    # everything
bun run lint && bun run format:check
bun run test           # all suites; needs kubectl (kustomize) + terraform 1.15.8
.cicd/check.sh         # exactly what CI runs
.cicd/build.sh identity   # print image tag, no Docker
ops/validate.sh [--server]
bun run job:daily | bun run worker publish|refresh <id> [key]
bun run job:feeds             # collect config/feeds.json into feeds.sqlite (no lease, no model)
bun run job:digest [YYYY-MM-DD]   # the Korean day's digest post; <3 articles -> skipped
bun run automation/cli.ts daily - <operator-key> --force-new   # extra post this period
```

## NOTES

- Topic order: Trends and own feed clusters (`FEED_TOPICS=true`) are screened together; topics the
  classifier marks `lasting` (practical info: 청약, benefits, rules, prices) go first, then the rest of
  Trends, then the rest of the feeds, then Google News clusters (`GOOGLE_NEWS_FALLBACK=true`); still
  none -> `skipped`.
  Deployed `TOPIC_PRIORITY=none` keeps the trend feed order (the code default `economy` would try
  economy candidates first).
- Cluster access is `ssh youtube kubectl ...` (node `jclee-prd`). `daily`/`digest` failures alert the
  `blog-telegram` chat once per outage and again on recovery (`automation/alerts.ts`, state in
  `/data/alerts.json`); details: `kubectl -n blog get jobs` and the pod log's `Worker error:` line.
- `TOPIC_MODE=trends` is the default (Google Trends KR); categories: entertainment, sports,
  economy, society, tech, life (`trends` kept for old URLs, hidden from nav with `automation`).
- LLM: `LLM_MODEL=gemini-4-neon` via ytauto-cpa `http://192.168.50.220:8317/v1` (Service externalIP,
  CLIProxyAPI gemini-web, shared with the YouTube automation). Its redeploys rename ids without
  notice (`gemini-app-*` gone 2026-11-23, `gemini-neon`/`gemini-hydrogen` gone 2026-11-26): every
  model call then fails `http-400` (`model_not_found`); check `GET /v1/models` first.
  `LLM_FALLBACK_MODEL` is an ordered, comma-separated chain asked in turn while calls fail at
  the HTTP level.
  Gemini web models rewrite URLs as `[url](url)` and paste whole articles as quotes (`generate()`
  repairs both). A model switch also edits the disclosure name in `blog-magazine.php`.
- Verify a model-facing change before merging: inject the changed files into a copy of `/app`
  (`cp -r /app /tmp/app`) in a one-off Job made from `cronjob/blog-daily` with an operator key.
- `blog-data` (worker state, post-id mapping, `feeds.sqlite`) is NOT backed up; slug adoption prevents duplicates.
  WordPress DB + wp-content back up daily at 04:00 to the `blog-backup` claim (7 sets).
- NetworkPolicy enforcement on the cluster is unproven; don't rely on it as the only control.
- GA4 via Site Kit REST in-pod needs the admin user set before plugins load (pre-seeded
  `$wp_filter['plugins_loaded']` calling `wp_set_current_user(1)`).
