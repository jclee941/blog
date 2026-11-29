# automation - publication worker

**Why this file:** score 10 (17 modules), distinct network domain. `README.md` is the operator contract.

## OVERVIEW

CLI worker: pick topic -> collect sources -> generate Korean article -> validate -> publish to WordPress.

## WHERE TO LOOK

| Task                                  | File             | Notes                                                                   |
| ------------------------------------- | ---------------- | ----------------------------------------------------------------------- |
| CLI arg parsing, exit/JSON line       | `cli.ts`         | Prints one `{"status":...}` line; nonzero exit on failure               |
| Outage alerts (Telegram)              | `alerts.ts`      | daily/digest: once per failing code, once on recovery; `alerts.json`    |
| Run records, day summary              | `runlog.ts`      | `record()` -> pod log + `runs.jsonl`; `summarizeRuns` is in `alerts.ts` |
| Orchestration, job keys, retry policy | `worker.ts`      | `run()`, `CommandSchema`, `failureCode()`, `OUTPUT_FAILURES`            |
| Env contract                          | `config.ts`      | `EnvSchema` (all vars + defaults), `SourcesSchema`                      |
| Bounded HTTP, `WorkerError`           | `http.ts`        | Timeouts, byte caps, typed error codes                                  |
| Source fetching / text extraction     | `collect.ts`     | formats `html`, `text`, `news`                                          |
| Trend topic selection                 | `trends.ts`      | Google Trends KR RSS, safety classifier, remembered picks               |
| Candidate failure boundary            | `candidates.ts`  | `selectArticle`, `GLOBAL_FAILURES`, `MODEL_CONFIGURATION_FAILURES`      |
| Evening digest post                   | `digest.ts`      | `publishDigest`, `kstDay`, `MIN_DIGEST_ARTICLES = 3`; no model call     |
| RSS XML -> arrays                     | `rss.ts`         | `many()`: Bun.XML one/several/absent child -> array (Trends, News)      |
| Feed database, clusters               | `feeds.ts`       | `collectFeeds` (CronJob), `feedClusters`, `storyTokens`; `feeds.sqlite` |
| Google News fallback                  | `google-news.ts` | 6 sections, clusters need 2 outlets, batchexecute publisher decoding    |
| Illustrations                         | `images.ts`      | gpt-image-2.6 -> WebP; failures are warnings, never block the post      |
| LLM calls, length expansion           | `model.ts`       | `classify`, `generateLongEnough` (short bodies, 1-of-3+ sources)        |
| Visible body length                   | `length.ts`      | What `MIN_ARTICLE_CHARS` counts                                         |
| Article validation                    | `validate.ts`    | `validateArticle`, `checkPublicContent`                                 |
| Markdown -> post HTML                 | `render.ts`      | Raw HTML disabled; `핵심 요약` box first, appends `참고 자료`           |
| WordPress REST                        | `wordpress.ts`   | create/adopt/update post, categories, tags                              |

## FLOW FACTS

- Keys: `PUBLISH_PERIOD=hour` (deployed) -> `daily:YYYY-MM-DDTHH`, id `daily-YYYY-MM-DD-HH`; `day`
  keeps `daily:YYYY-MM-DD`. Operator keys get their own id (`-<digest12>` suffix) and hit
  `daily-limit-reached` unless `--force-new`. `refresh` drafts under `refresh-<digest(key)>`.
- `digest:YYYY-MM-DD` (`kstDay`), slug `digest-YYYY-MM-DD`: not an `Article` (no sources, not counted);
  <3 posts -> `skipped` / `too-few-articles`; posts deleted in WordPress (404) are left out.
- `feeds` skips the writer lease and uses its own `/data/feeds.sqlite` (rows older than
  `FEED_RETENTION_HOURS` are deleted). `feedClusters` groups the last `FEED_WINDOW_HOURS` around
  each cluster's newest headline (2+ uncommon shared story tokens, no chaining); 2+ outlets each.
- `chooseTopics` screens Trends and feeds before yielding: `classify` marks each safe topic `lasting`
  (still searched in weeks) and suggests a category; lasting topics from both go first, then the rest
  of Trends, then feeds; within a provider `TOPIC_PRIORITY` breaks ties. Google News stays last.
- `chat()` resends a timed-out request once (a dropped connection 3 times); a model that timed out is
  skipped for the rest of the run (`stalledModels`, keyed by the run signal) while a later model
  remains; `http-*` failures walk the comma-separated `LLM_FALLBACK_MODEL` chain in order
  (timing `<call>@<model>`, `generation.model` records who answered). `LLM_STRICT_JSON=false` sends
  `json_object` instead of strict `json_schema` for models that stall. Replies Zod-checked.
  The strict schema lists every property in `required` (optional ones as `anyOf [..., null]`, the
  OpenAI rule) and `chatOnce` drops null fields from the reply before parsing.
- `generateLongEnough`: a short draft is expanded by `LLM_MODEL`; still short, the first
  `LLM_FALLBACK_MODEL` (deployed `gemini-4-hydrogen`) expands the longest draft once more.
- One 2700 s run signal (Job deadline 3000 s) for every call, lease wait included; WordPress
  `connect` runs first. `cli.ts` aborts the run on SIGTERM so the attempt is recorded `retryable`
  and the lease is released instead of lingering for its 15 min TTL.
- Trend sources persist across retry/refresh (`trendPick`); sources another approved article cites
  are ineligible (`no-new-source-revisions`).
- Story dedup (`retellsStory`, 48 h): skipped before the safety call on a shared news URL, a headline
  sharing 2 story tokens with title+tags, or a search term equal to a recent tag (`docs/architecture.md`).
- Tag reuse: `generate()` sends `existingTags` (`recentTags`: <=40 tags of approved articles from the
  last 30 days, most used first; local store only) so tag archives grow into hubs.
- Unusable model output retries up to `MAX_OUTPUT_ATTEMPTS = 3` per key, then fails permanently.
- `selectArticle`: a local discovery or classifier failure logs `phase-rejected` and advances to the
  next phase (Trends, feeds, then Google News). If no candidate is selected, any phase failure is retryable.
- Per candidate, prepare -> write -> validate; local `WorkerError`s and Zod/JSON errors (mapped to
  `invalid-external-data`) log `candidate-rejected` and advance to the next candidate. Global codes,
  model 401/403/404/405/415, cancellation, storage failures and unexpected errors still propagate.
- Generation `http-*` errors other than model configuration failures are retryable, even for 400.
  Only permanent candidate rejections are remembered (`rejectTrend`). Exhaustion with a retryable
  failure gives `all-candidates-transient` (or `remaining-candidates-transient` if some candidates
  were permanently rejected). Otherwise it gives `skipped` / `no-eligible-trend` with a `rejected` list.
- Images stop at the first failed role: no featured image -> none; a failed body figure keeps the
  earlier ones (warning carries `role`).
- News/citation fetches follow <=3 same-registrable-domain redirects; model and WordPress never do.
- Rejected drafts are not persisted (retry calls the model again); transient link-check failures keep the draft.
- Every model/image request logs `{"status":"timing","call","outcome","ms"}` to stderr (`timed()`);
  article calls name their pass (`trend-article.md:draft|expand|broaden|repair`).
- Run records: `record()` replaces bare `console.warn/error` JSON lines; `cli.ts` appends each daily
  run (status, code, timings, rejection causes; no headlines or ids) to `/data/runs.jsonl` (30 days,
  pruned by digest). `runs [YYYY-MM-DD]` prints the Korean day's summary without a lease; the digest
  run sends it to Telegram. A succeeded daily whose `LLM_MODEL` call got a 4xx (not 408/429) alerts
  once as `daily-model` / `primary-model-http-<status>` with the ids `/models` serves now.
- Lease: 60 s heartbeat (failure aborts every call); busy -> `storage-busy` unless `LEASE_WAIT_MS`
  (deployed: daily 300 s, digest 1800 s).

## CONVENTIONS

- Failures are `new WorkerError("<kebab-code>", transient?, detail?)`; the code is the JSON line's
  only field. `detail` (e.g. the unreachable host) goes to the redacted `Worker error:` line.
  `transient = true` -> job `retryable` under the same key. Unusable-model-output codes belong in
  `OUTPUT_FAILURES`. `failureCode` maps `StorageError` -> `storage-<code>`, other Zod/JSON ->
  `invalid-external-data`, anything else -> `worker-operational-failure`.
- Network/model/REST calls happen outside SQLite transactions, with `cancellation.signal`.
- External text (sources, headlines, model output) is untrusted data: parse with Zod at the edge.

## ANTI-PATTERNS

- Printing `Settings` or anything containing `LLM_API_KEY` / `WP_APP_PASSWORD`.
- Reader-visible article ids, source hashes, model or prompt names (`checkPublicContent` rejects).
- Changing a published post's slug, or creating WordPress users (wp-setup owns the publisher).
- Deriving the public slug from the date; it always comes from the model.

## TESTS

`bun test --timeout 30000 ./tests/automation` - `run()` against `wordpress-fixture.ts` (wire-level
REST) and a loopback model/source server (`fixture.ts`, default `TOPIC_MODE=sources`).
