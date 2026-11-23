# automation - publication worker

**Why this file:** score 10 (16 modules, `WorkerError` in 12 files). Distinct domain: the network
side (sources, Trends, LLM, WordPress REST). `README.md` is the operator contract; this is the map.

## OVERVIEW

CLI worker: pick topic -> collect sources -> generate Korean article -> validate -> publish to WordPress.

## WHERE TO LOOK

| Task                                  | File             | Notes                                                                |
| ------------------------------------- | ---------------- | -------------------------------------------------------------------- |
| CLI arg parsing, exit/JSON line       | `cli.ts`         | Prints one `{"status":...}` line; nonzero exit on failure            |
| Outage alerts (Telegram)              | `alerts.ts`      | daily/digest: once per failing code, once on recovery; `alerts.json` |
| Orchestration, job keys, retry policy | `worker.ts`      | `run()`, `CommandSchema`, `failureCode()`, `OUTPUT_FAILURES`         |
| Env contract                          | `config.ts`      | `EnvSchema` (all vars + defaults), `SourcesSchema`                   |
| Bounded HTTP, `WorkerError`           | `http.ts`        | Timeouts, byte caps, typed error codes                               |
| Source fetching / text extraction     | `collect.ts`     | formats `html`, `text`, `news`                                       |
| Trend topic selection                 | `trends.ts`      | Google Trends KR RSS, deny list, safety classifier, remembered picks |
| Candidate failure boundary            | `candidates.ts`  | `selectArticle`, `GLOBAL_FAILURES`, `MODEL_CONFIGURATION_FAILURES`   |
| Evening digest post                   | `digest.ts`      | `publishDigest`, `kstDay`, `MIN_DIGEST_ARTICLES = 3`; no model call  |
| RSS XML -> arrays                     | `rss.ts`         | `many()`: Bun.XML one/several/absent child -> array (Trends, News)   |
| Google News fallback                  | `google-news.ts` | 6 sections, clusters need 2 outlets, batchexecute publisher decoding |
| Illustrations                         | `images.ts`      | gpt-image-2.6 -> WebP; failures are warnings, never block the post   |
| LLM calls, length expansion           | `model.ts`       | `classify`, `generateLongEnough` (short bodies, 1-of-3+ sources)     |
| Visible body length                   | `length.ts`      | What `MIN_ARTICLE_CHARS` counts                                      |
| Article validation                    | `validate.ts`    | `validateArticle`, `checkPublicContent`                              |
| Markdown -> post HTML                 | `render.ts`      | Raw HTML disabled; `핵심 요약` box first, appends `참고 자료`        |
| WordPress REST                        | `wordpress.ts`   | create/adopt/update post, categories, tags                           |

## FLOW FACTS

- Keys: `PUBLISH_PERIOD=hour` (deployed) -> `daily:YYYY-MM-DDTHH`, id `daily-YYYY-MM-DD-HH`; `day`
  keeps `daily:YYYY-MM-DD`. Operator keys get their own id (`-<digest12>` suffix) and hit
  `daily-limit-reached` unless `--force-new`. `refresh` drafts under `refresh-<digest(key)>`.
- `digest` key `digest:YYYY-MM-DD` (Korean day, `kstDay`); slug `digest-YYYY-MM-DD`, category
  `digest`. Not an `Article`: no sources, no `MAX_NEW_ARTICLES` count. <3 posts -> `skipped` /
  `too-few-articles`. Posts deleted in WordPress (404) are left out.
- `chooseTopics` tries `TOPIC_PRIORITY` candidates first per provider; `classify` suggests a category.
- `chat()` resends a timed-out request (3 attempts, inside the run signal). When `LLM_MODEL`'s
  attempts end in an `http-*` error, the request goes once more to `LLM_FALLBACK_MODEL` (timing line
  `<call>@<model>`); the article records the model that answered in `generation.model`.
  `LLM_STRICT_JSON=true` sends strict `json_schema`; `false` -> `json_object` for models that
  stall. Replies Zod-checked.
- One 2700 s run signal (Job deadline 3000 s) for every call; WordPress `connect` runs first.
- A trend article keeps its chosen news sources across retry and refresh (`trendPick`).
- Sources already cited by another approved article are ineligible (`no-new-source-revisions`).
- Story-level dedup (`retellsStory`, 48 h after `publishedAt`): a candidate is skipped before the
  safety call when a news URL is a recent article's source, its top headline shares
  `MIN_SHARED_HEADLINE_TOKENS = 2` story tokens with the title+tags, or the whole Trends search term
  equals a recent tag. Calibration and token rules: `docs/architecture.md` (trend selection).
- Tag reuse: `generate()` sends `existingTags` (`recentTags`: up to 40 tags of approved articles
  published in the last 30 days, most used first, ties by most recent use; local store, no WordPress
  call) so the model reuses spellings and tag archives grow into hubs.
- Unusable model output retries up to `MAX_OUTPUT_ATTEMPTS = 3` per key, then fails permanently.
- `selectArticle` runs prepare -> write -> validate per candidate (Trends, then Google News when
  `GOOGLE_NEWS_FALLBACK`). A candidate-local `WorkerError` rejects it and tries the next; global
  codes, model 401/403/404/405/415 during generation, non-WorkerErrors and aborts propagate.
- Only permanent rejections are remembered (`rejectTrend`). All-transient -> retryable
  `all-candidates-transient`; else `skipped` / `no-eligible-trend` with a `rejected` list.
  Every rejection also logs a `candidate-rejected` warning, even when a later candidate publishes.
- Images stop at the first failed role: no featured image -> none; a failed body figure keeps the
  earlier ones (warning carries `role`).
- News pages and citation checks follow <=3 same-registrable-domain redirects; model and
  WordPress requests never follow redirects.
- Rejected drafts are not persisted (retry calls the model again); transient link-check failures keep the draft.
- Every model and image request prints `{"status":"timing","call","outcome","ms"}` to stderr
  (`timed()` in `http.ts`): the pod log shows where a slow run spent its time. Article calls name
  their pass (`trend-article.md:draft|expand|broaden|repair`); each pass may take 3 attempts.
- Lease heartbeat every 60 s; heartbeat failure aborts via the shared `AbortController`.
- A busy lease fails at once as `storage-busy` unless `LEASE_WAIT_MS` (default 0) allows a wait;
  the `digest` CronJob sets 30 min so it outlasts a long 21:10 daily.

## CONVENTIONS

- Failures are `new WorkerError("<kebab-code>", transient?, detail?)`; the code is the JSON line's
  only field. `detail` (e.g. the unreachable host) goes to the redacted `Worker error:` line.
  `transient = true` -> job `retryable` under the same key. Unusable-model-output codes belong in
  `OUTPUT_FAILURES`. `failureCode` maps `StorageError` -> `storage-<code>`, Zod/JSON ->
  `invalid-external-data`, anything else -> `worker-operational-failure`.
- Network/model/REST calls happen outside SQLite transactions, with `cancellation.signal`.
- External text (sources, headlines, model output) is untrusted data: parse with Zod at the edge.

## ANTI-PATTERNS

- Printing `Settings` or anything containing `LLM_API_KEY` / `WP_APP_PASSWORD`.
- Reader-visible article ids, source hashes, model or prompt names (`checkPublicContent` rejects).
- Changing a published post's slug, or creating WordPress users (wp-setup owns the publisher).
- Deriving the public slug from the date; it always comes from the model.

## TESTS

`bun test --timeout 30000 ./tests/automation` - drives `run()` against `tests/automation/
wordpress-fixture.ts` (wire-level REST) and a loopback model/source server (`fixture.ts`).
The fixture defaults `TOPIC_MODE=sources`; trend tests opt in.
