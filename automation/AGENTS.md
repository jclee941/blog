# automation - publication worker

Distinct network domain (`automation/README.md` is the operator contract).

## OVERVIEW

CLI worker: pick topic -> collect sources -> generate Korean article -> validate -> publish to WordPress.

## WHERE TO LOOK

| Task                                  | File                 | Notes                                                                                          |
| ------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------- |
| CLI args, SIGTERM, exit code          | `cli.ts`             | Last line is the `{"status":...}` result; exit 42 = permanent failure                          |
| Outage alerts (Slack)                 | `alerts.ts`          | daily/digest: once per failing code, once on recovery; `alerts-<command>.json`                 |
| Typed boundary classification         | `boundary.ts`        | Single failure-classification seam (`classifyFailure`, `workerFailure`, `failureCode`)         |
| Run records, day summary              | `runlog.ts`          | `beginRun()`, `record()` -> pod log + `runs.jsonl`; `summarizeRuns` is in `alerts.ts`          |
| Orchestration, job keys, retry policy | `worker.ts`          | `run()`, `CommandSchema`, `OUTPUT_FAILURES`, `RUN_BUDGET_MS`, `SHUTDOWN_MS`                    |
| Env contract                          | `config.ts`          | `EnvSchema`, `ENV_KEYS`, `SourcesSchema`                                                       |
| Bounded HTTP, `WorkerError`           | `http.ts`            | Timeouts, byte caps, typed error codes                                                         |
| Source fetching / text extraction     | `collect.ts`         | formats `html`, `text`, `news`, `reference`                                                    |
| Deep Research primary-source lookup   | `deep-research.ts`   | `enrichWithDeepResearch`: native SSE briefing + official `.go.kr`/`.or.kr` snapshot collection |
| Trend topic selection                 | `trends.ts`          | Google Trends KR RSS, safety classifier, remembered picks                                      |
| Official press release matching       | `policy-release.ts`  | Matches official ministry press releases onto trending topics before writing                   |
| Candidate failure boundary            | `candidates.ts`      | `selectArticle`, uses `boundary.ts` (`classifyFailure`)                                        |
| Evening digest post                   | `digest.ts`          | `publishDigest`, `kstDay`, `MIN_DIGEST_ARTICLES`; no model call                                |
| RSS XML -> arrays                     | `rss.ts`             | `many()`: Bun.XML one/several/absent child -> array (Trends, News)                             |
| Feed database, clusters               | `feeds.ts`           | `collectFeeds` (CronJob), `feedClusters`, `storyTokens`; `feeds.sqlite`                        |
| Public data alerts                    | `opendata-alerts.ts` | SQLite outage/recovery state (`opendata-alerts.sqlite`) for `[blog_data]` blocks               |
| Public data blocks                    | `opendata.ts`        | `publishOpenData`: 청약홈 + 주택금융공사 -> `[blog_data]` blocks -> `blog/v1/data`             |
| Google News fallback                  | `google-news.ts`     | 6 sections, clusters need 2 outlets, batchexecute publisher decoding                           |
| Image generation providers            | `image-provider.ts`  | Gemini / OpenAI image generation transport called by `images.ts`                               |
| Illustrations                         | `images.ts`          | `IMAGE_MODEL` -> WebP; failures never block the post                                           |
| LLM calls, length expansion           | `model.ts`           | `classify`, `generateLongEnough` (short bodies, 1-of-3+ sources), content-hashed promptVersion |
| Visible body length                   | `length.ts`          | What `MIN_ARTICLE_CHARS` counts                                                                |
| Article validation                    | `validate.ts`        | `validateArticle`, `checkPublicContent`                                                        |
| Markdown -> post HTML                 | `render.ts`          | Raw HTML disabled; `핵심 요약` box first, appends `참고 자료`                                  |
| WordPress REST                        | `wordpress.ts`       | create/adopt/update post, strict slug category match (`wordpress-category-missing`), tags      |

## FLOW FACTS

- Job keys: with `PUBLISH_PERIOD` set to `day` (`deploy/k3s/worker.env`), `kstDay` -> `daily:YYYY-MM-DD`, id
  `daily-YYYY-MM-DD`; `hour` keeps UTC `daily:YYYY-MM-DDTHH` / `daily-YYYY-MM-DD-HH`. Operator keys
  get their own id (`-<digest12>` suffix) and hit `daily-limit-reached` unless `--force-new`.
  `refresh` drafts under `refresh-<digest(key)>`.
- `digest:YYYY-MM-DD` (`kstDay`): not an `Article`; fewer than `MIN_DIGEST_ARTICLES` -> `skipped` /
  `too-few-articles`.
- `feeds`, `opendata` and `runs` take no writer lease; `feeds` has its own `/data/feeds.sqlite` and
  runs under `RUN_BUDGET_MS.feeds`. A feed with `service: "policy-news"` is a data.go.kr service:
  asked with the key and two Korean days, failed alone (`service-key-missing`) without `DATA_GO_KR_SERVICE_KEY`.
- `opendata` builds and stores each block (`housing-schedule`, `housing-scores`, `loan-didimdol`,
  `loan-jeonse`) on its own: a failed one is listed in `failed` and keeps its last stored version, none
  stored -> `opendata-unavailable` (retryable). The names must match `BLOG_DATA_BLOCKS` in
  `blog-opendata.php`; the WordPress fixture reads that list. apis.data.go.kr refuses with a 200
  document: reason 04 (the provider did not answer) is asked three times in all, any other reason is
  final (`data-go-kr-refused-<reason>`).
- `chooseTopics` screens Trends and feeds first (`classify`: safe, `lasting`, category), yields lasting
  topics of both, then (unless `TOPIC_REQUIRE_LASTING=true`) the rest of Trends, then feeds
  (`TOPIC_PRIORITY` ranks within a provider; `TOPIC_EXCLUDE` categories are dropped).
  Only six feed clusters are screened per run. `screeningOrder` lets clusters with a ministry press
  release (feeds marked `official`) and clusters whose headline has a practical word
  (`PRACTICAL_HEADLINE`: 청약, 세금, 연금, 지원금, 요금...) take turns ahead of the largest ones;
  a cluster that is both leads.
  A cluster keeps every outlet's link; `pressReleasesFirst` puts press releases first among the five
  `fetchNews` reads. After `fetchNews` succeeds, `enrichWithDeepResearch` runs
  `DEEP_RESEARCH_MODELS` via native Gemini SSE (`prompts/deep-research.md`), resolves redirect
  citations, ranks primary `.go.kr`/`.or.kr` pages, and fetches up to three `reference` HTML
  snapshots into `BlogStore` (warnings emit `deep-research-skipped` without blocking publication).
- `chat()`: a timed-out request is resent once (a dropped connection 3 times); `http-*` failures
  walk `LLM_FALLBACK_MODEL` in order (timing `<call>@<model>`); a model that timed out is skipped for
  the rest of the run (`stalledModels`, keyed by the run signal) while a later model remains.
- `generateLongEnough`: `LLM_MODEL` expands a short draft, then the first fallback model once more.
- `daily` in trends mode runs under `RUN_BUDGET_MS.daily` (below `blog-daily`'s `activeDeadlineSeconds`
  in `deploy/k3s/jobs.yaml`), lease wait included. `cli.ts` aborts the run on SIGTERM: attempt
  recorded `retryable`, lease released (TTL is 15 min).
- Trend sources persist across retry/refresh (`trendPick`); a source an approved article already
  cites is ineligible (`no-new-source-revisions`). Story dedup: `retellsStory`, 48 h.
- `selectArticle`: `boundary.ts` routes failed phases to `phase-rejected` and failed candidates to
  `candidate-rejected`, trying the next candidate. Global codes, model 401/403/404/405/415,
  cancellation and storage failures propagate. Only permanent rejections are remembered (`rejectTrend`).
- Outcomes: a retryable failure left over -> `all-candidates-transient` / `remaining-candidates-transient`;
  none -> `skipped` / `no-eligible-trend`. Unusable model output: `MAX_OUTPUT_ATTEMPTS` per key.
- Rejected drafts are not persisted (retry calls the model again); transient link-check failures keep the draft.
- `record()` lines (`timing` per model/image call, `warning` per rejection with its `keyword`, `pick`
  with the written topic) go to the pod log and, for `daily`, to `/data/runs.jsonl` (30 days, plus
  the WordPress `post` id of a succeeded run). `runs [YYYY-MM-DD]`: the day's summary; digest sends it.
- A succeeded daily whose `LLM_MODEL` call got a 4xx (not 408/429) alerts once as `daily-model` /
  `primary-model-http-<status>` with the ids `/models` serves now, and once when it answers again.
- Lease: 60 s heartbeat (failure aborts every call); busy -> `storage-busy` unless `LEASE_WAIT_MS`.

## CONVENTIONS

- Failures are `new WorkerError("<kebab-code>", transient?, detail?)`; `detail` (e.g. the unreachable
  host) goes to the redacted `Worker error:` line. `transient = true` -> job `retryable` under the
  same key. Unusable-model-output codes belong in `OUTPUT_FAILURES`. `failureCode` in `boundary.ts`
  maps `StorageError` -> `storage-<code>`, other Zod/JSON -> `invalid-external-data`, else
  `worker-operational-failure`.
- Network/model/REST calls happen outside SQLite transactions, with `cancellation.signal`.

## ANTI-PATTERNS

- Printing `Settings` or anything containing `LLM_API_KEY` / `WP_APP_PASSWORD`.
- Reader-visible article ids, source hashes, model or prompt names (`checkPublicContent` rejects).
- Changing a published post's slug (it comes from the model, never the date), or creating
  WordPress users (wp-setup owns the publisher) or categories (wp-setup creates `BLOG_CATEGORIES`).
- A bare `console.warn/error` JSON line: it would be missing from the run record; use `record()`.

## TESTS

`bun test ./tests/automation`; harness and fixture knobs: `tests/AGENTS.md`.
