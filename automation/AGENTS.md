# automation - publication worker

**Why this file:** score 10 (~35 exports, `run` referenced 112x, own README). Distinct domain:
network side of the system (sources, Google Trends, LLM, WordPress REST). `README.md` here is
the operator contract; this file is the code map.

## OVERVIEW

CLI worker: pick topic -> collect sources -> generate Korean article -> validate -> publish to WordPress.

## WHERE TO LOOK

| Task                                  | File                                                   | Notes                                                                |
| ------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------- |
| CLI arg parsing, exit/JSON line       | `cli.ts`                                               | Prints one `{"status":...}` line; nonzero exit on failure            |
| Orchestration, job keys, retry policy | `worker.ts`                                            | `run()`, `CommandSchema`, `failureCode()`, `OUTPUT_FAILURES`         |
| Env contract                          | `config.ts`                                            | `EnvSchema` (all vars + defaults), `SourcesSchema`                   |
| Bounded HTTP, `WorkerError`           | `http.ts`                                              | Timeouts, byte caps, typed error codes                               |
| Source fetching / text extraction     | `collect.ts`                                           | formats `html`, `text`, `news`                                       |
| Trend topic selection                 | `trends.ts`                                            | Google Trends KR RSS, deny list, safety classifier, remembered picks |
| Candidate failure boundary            | `candidates.ts`                                        | `selectArticle`, `GLOBAL_FAILURES`, `MODEL_CONFIGURATION_FAILURES`   |
| Google News fallback                  | `google-news.ts`                                       | 6 sections, clusters need 2 outlets, batchexecute publisher decoding |
| Illustrations                         | `images.ts`                                            | gpt-image-2.5 -> WebP; failures are warnings, never block the post   |
| RSS array helper                      | `rss.ts`                                               | `many()`: single-or-array XML items                                  |
| LLM calls, length expansion           | `model.ts`                                             | `classify`, `generateLongEnough` (retries short bodies)              |
| Visible body length                   | `length.ts`                                            | What `MIN_ARTICLE_CHARS` counts                                      |
| Article validation                    | `validate.ts`                                          | `validateArticle`, `checkPublicContent`                              |
| Markdown -> post HTML                 | `render.ts`                                            | Raw HTML disabled; appends `참고 자료`                               |
| WordPress REST                        | `wordpress.ts`                                         | create/adopt/update post, categories, tags                           |
| Evening digest post                   | `digest.ts`                                            | `publishDigest`: day's posts by category, no model call              |
| Prompts                               | `../prompts/*.md`                                      | `article`, `trend-article`, `trend-safety`, `article-image`          |
| Config data                           | `../config/sources.json`, `../config/trends-deny.json` |                                                                      |

## FLOW FACTS

- `TOPIC_MODE` defaults to `trends`; test fixture defaults to `sources`, trend tests opt in.
- Keys: `PUBLISH_PERIOD=hour` (deployed) -> `daily:YYYY-MM-DDTHH`, id `daily-YYYY-MM-DD-HH`; `day`
  keeps `daily:YYYY-MM-DD`. Operator keys get their own id (`-<digest12>` suffix) and hit
  `daily-limit-reached` unless `--force-new`. `refresh` drafts under `refresh-<digest(key)>`.
- `digest` key `digest:YYYY-MM-DD` (Korean day, `kstDay`); slug `digest-YYYY-MM-DD`, category
  `digest`. Not an `Article`: no sources, no `MAX_NEW_ARTICLES` count. <3 posts -> `skipped` /
  `too-few-articles`. Posts deleted in WordPress (404) are left out.
- `classify` also returns a suggested category; `chooseTopics` tries `TOPIC_PRIORITY` (default
  `economy`) candidates first per provider, stable otherwise.
- A model request that times out is sent again, up to 3 attempts (`chat()`), inside the run signal.
- Daily trends run shares one 2700 s signal (Job deadline 3000 s) for every network call.
- WordPress credentials are checked (`connect`) before any source or model call.
- A trend article keeps its chosen news sources across retry and refresh (`trendPick`).
- Sources already cited by another approved article are ineligible (`no-new-source-revisions`).
- Unusable model output retries up to `MAX_OUTPUT_ATTEMPTS = 3` per key, then fails permanently.
- `selectArticle` runs prepare -> write -> validate per candidate (Trends, then Google News when
  `GOOGLE_NEWS_FALLBACK`). A candidate-local `WorkerError` rejects it and tries the next; global
  codes, model 401/403/404/405/415 during generation, non-WorkerErrors and aborts propagate.
- Only permanent rejections are remembered (`rejectTrend`). All-transient -> retryable
  `all-candidates-transient`; otherwise exhaustion succeeds as `skipped` / `no-eligible-trend`
  with a `rejected` list that `.cicd/job-watch` parses: keep its JSON shape.
- News pages and citation checks follow <=3 same-registrable-domain redirects; model and
  WordPress requests never follow redirects.
- Rejected drafts are not persisted (retry calls the model again); transient link-check failures keep the draft.
- Lease heartbeat every 60 s; heartbeat failure aborts via the shared `AbortController`.

## CONVENTIONS

- Failures are `new WorkerError("<kebab-code>", transient?)`; the code is the only thing printed.
  `transient = true` -> job `retryable` under the same key. Unusable-model-output codes belong in
  `OUTPUT_FAILURES`. `failureCode` maps `StorageError` -> `storage-<code>`, Zod/JSON ->
  `invalid-external-data`, anything else -> `worker-operational-failure`.
- Network/model/REST calls happen outside SQLite transactions, with `cancellation.signal`.
- External text (sources, headlines, model output) is untrusted data: parse with Zod at the edge.
- `blog/no-em-dash-copy` lint rule applies here: no U+2014 in string literals.

## ANTI-PATTERNS

- Printing `Settings` or anything containing `LLM_API_KEY` / `WP_APP_PASSWORD`.
- Reader-visible article ids, source hashes, model or prompt names (`checkPublicContent` rejects).
- Changing a published post's slug, or creating WordPress users (wp-setup owns the publisher).
- Deriving the public slug from the date; it always comes from the model.

## TESTS

`bun test --timeout 30000 ./tests/automation` - drives `run()` against `tests/automation/
wordpress-fixture.ts` (wire-level REST) and a loopback model/source server (`fixture.ts`).
Type check: `bun check --no-script --project tests/automation/tsconfig.json`.
